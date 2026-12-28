import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.WRANGLER_SEND_METRICS = 'false'
const { unstable_startWorker: startWorker } = await import('wrangler')

// Node cannot create a 101 response, so check real upgrades in workerd.
const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'honovel-websocket-'))
let worker: Awaited<ReturnType<typeof startWorker>> | undefined

function echo(url: URL): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url)
    const timeout = setTimeout(() => {
      socket.close()
      reject(new Error(`No WebSocket reply from ${url.pathname}.`))
    }, 15_000)
    socket.onopen = () => socket.send('hello')
    socket.onmessage = ({ data }) => {
      clearTimeout(timeout)
      socket.close()
      resolve(data)
    }
    socket.onerror = () => {
      clearTimeout(timeout)
      reject(new Error(`WebSocket upgrade failed for ${url.pathname}.`))
    }
  })
}

try {
  fs.cpSync(path.resolve('core'), path.join(projectRoot, 'core'), { recursive: true })
  fs.symlinkSync(path.resolve('node_modules'), path.join(projectRoot, 'node_modules'), 'junction')
  fs.writeFileSync(path.join(projectRoot, 'package.json'), '{"type":"module"}\n')
  fs.writeFileSync(path.join(projectRoot, 'index.ts'), `
import { DurableObject } from 'cloudflare:workers'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { registerExceptionHandler, requestContext, setErrorRenderer } from './core'

export class Room extends DurableObject {
  fetch(request) {
    if (request.headers.get('Upgrade') !== 'websocket') return new Response('Upgrade required', { status: 426 })
    const { 0: client, 1: server } = new WebSocketPair()
    this.ctx.acceptWebSocket(server)
    return new Response(null, { status: 101, webSocket: client })
  }
  webSocketMessage(socket, message) {
    socket.send('echo ' + message)
  }
}

const app = new Hono()
app.use('*', requestContext({ generateRequestId: () => 'request-1' }))
app.use('/cors/*', cors())
const forward = (context) => context.env.ROOMS.getByName('lobby').fetch(context.req.raw)
app.get('/rooms', forward)
app.get('/cors/rooms', forward)
app.get('/failed', () => { throw new Error('fixture failure') })
setErrorRenderer(app, () => Response.redirect('https://example.com/error', 303))
registerExceptionHandler(app)
export default app
`)
  const config = path.join(projectRoot, 'wrangler.json')
  fs.writeFileSync(config, JSON.stringify({
    name: 'honovel-websocket-check',
    main: 'index.ts',
    compatibility_date: '2026-09-22',
    durable_objects: { bindings: [{ name: 'ROOMS', class_name: 'Room' }] },
    migrations: [{ tag: 'v1', new_sqlite_classes: ['Room'] }],
  }))

  worker = await startWorker({
    config,
    dev: { server: { hostname: '127.0.0.1', port: 0 }, inspector: false, watch: false, persist: false, logLevel: 'none' },
  })
  await worker.ready
  const url = await worker.url

  const plain = await fetch(new URL('/rooms', url))
  assert.equal(plain.status, 426)
  assert.equal(await plain.text(), 'Upgrade required')
  assert.equal(plain.headers.get('x-request-id'), 'request-1')
  assert.equal(plain.headers.get('x-content-type-options'), 'nosniff')

  const failed = await fetch(new URL('/failed', url), { redirect: 'manual' })
  assert.equal(failed.status, 303)
  assert.equal(failed.headers.get('x-request-id'), 'request-1')

  for (const pathname of ['/rooms', '/cors/rooms']) {
    const target = new URL(pathname, url)
    target.protocol = 'ws:'
    assert.equal(await echo(target), 'echo hello')
  }
  console.log('[Honovel] WebSocket upgrade check in workerd passed.')
} finally {
  await worker?.dispose()
  fs.rmSync(projectRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}
