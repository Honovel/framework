# Durable Objects

Honovel uses a Durable Object for its default [cache](/cache). Your application can define its own next to it, for example to connect several WebSocket clients to one room.

A Durable Object is a plain Cloudflare class. The Workers runtime creates it, not Honovel: classes that extend `DurableObject`, `WorkerEntrypoint` or `WorkflowEntrypoint` from `cloudflare:workers`, directly or through a base class, are not registered as DI services. You cannot inject them, and they cannot use constructor injection. Read bindings from `this.env`.

## Define the class

Create the class under `src/`, for example in `src/features/rooms/SignalingRoom.ts`. This room forwards every message to the other connected clients:

```ts
import { DurableObject } from 'cloudflare:workers'

export class SignalingRoom extends DurableObject<CloudflareBindings> {
  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('Expected a WebSocket upgrade.', { status: 426 })
    }

    const { 0: client, 1: server } = new WebSocketPair()
    this.ctx.acceptWebSocket(server)
    return new Response(null, { status: 101, webSocket: client })
  }

  async webSocketMessage(sender: WebSocket, message: string | ArrayBuffer) {
    for (const socket of this.ctx.getWebSockets()) {
      if (socket !== sender) socket.send(message)
    }
  }

  async webSocketClose(socket: WebSocket, code: number, reason: string) {
    // These codes only report how a connection ended and cannot be sent back.
    socket.close([1005, 1006, 1015].includes(code) ? 1000 : code, reason)
  }
}
```

## Export it from the entry

Wrangler finds Durable Object classes among the exports of the Worker entry. Export yours from the root `index.ts`, next to the cache class:

```ts
import { createHonoApp } from 'honovel'
import type { AppEnv } from './src/env'

export { HonovelCacheDurableObject } from 'honovel/cloudflare'
export { SignalingRoom } from './src/features/rooms/SignalingRoom'

const app = createHonoApp<AppEnv>()
export default app
```

## Add the binding and migration

Add a binding and a new migration entry to `wrangler.jsonc`. Keep the existing cache binding and its migration:

```jsonc
{
  "durable_objects": {
    "bindings": [
      { "name": "HONOVEL_CACHE", "class_name": "HonovelCacheDurableObject" },
      { "name": "ROOMS", "class_name": "SignalingRoom" }
    ]
  },
  "migrations": [
    { "tag": "v1", "new_sqlite_classes": ["HonovelCacheDurableObject"] },
    { "tag": "v2", "new_sqlite_classes": ["SignalingRoom"] }
  ]
}
```

Then regenerate the binding types, which adds `ROOMS` to `CloudflareBindings`:

```bash
npm run cf-typegen
```

## Forward a request from a controller

Inject the Hono context to get typed bindings, pick an object by name and pass it the original request:

```ts
import { BaseUrl, Get } from 'honovel'
import { Context } from 'hono'
import { Controller } from '#src/runtime/Controller'
import type { AppEnv } from '../../../env'

@BaseUrl('/rooms')
export class RoomController extends Controller {
  constructor(private readonly honoContext: Context<AppEnv>) {
    super()
  }

  @Get('/:code')
  connect(code: string): Promise<Response> {
    const { env, req } = this.honoContext
    return env.ROOMS.getByName(code).fetch(req.raw)
  }
}
```

A returned `Response` passes through unchanged, including a `101 Switching Protocols` response with its WebSocket. With the default `/api` prefix and an API-only project, clients connect to `ws://localhost:8788/api/rooms/<code>`. All clients using the same code reach the same object. Controller middleware and authentication decorators run before the request is forwarded.

## Response headers

The headers of a response returned by a Durable Object are immutable. Middleware that writes headers after `next()` fails with `TypeError: Can't modify immutable headers.` and the request ends with a `500`.

In your own middleware, return an upgrade response unchanged and copy any other response before changing it:

```ts
import { BaseMiddleware, type MiddlewareNext } from 'honovel'
import type { Context } from 'hono'

export class PoweredByMiddleware extends BaseMiddleware {
  async handle(context: Context, next: MiddlewareNext) {
    const response = await next()
    if (response.status === 101) return response

    const copy = new Response(response.body, response)
    copy.headers.set('X-Powered-By', 'Honovel')
    return copy
  }
}
```

Honovel's [`requestContext()`](/logging) handles these responses itself: it adds its headers to a copy and passes an upgrade through unchanged.

Hono's `secureHeaders()` writes to the original headers. If you use it, skip the forwarded paths in `index.ts`:

```ts
import { secureHeaders } from 'hono/secure-headers'

const secure = secureHeaders()

app.use('*', (context, next) =>
  context.req.path.startsWith('/api/rooms/') ? next() : secure(context, next))
```

Skipped requests get none of its headers.

## Nuxt development server

The API proxy in the Nuxt starter forwards HTTP requests, but not WebSocket upgrades. To connect through `localhost:5173`, add a Nitro development proxy for the WebSocket path in `frontend/nuxt.config.ts` and keep the existing `vite.server.proxy` entries:

```ts
export default defineNuxtConfig({
  nitro: {
    devProxy: {
      '/api/rooms': { target: `${backendDevUrl}/api/rooms`, ws: true },
    },
  },
})
```
