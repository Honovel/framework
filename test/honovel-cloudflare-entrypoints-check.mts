import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'honovel-cloudflare-entrypoints-'))

function write(file: string, content: string) {
  const target = path.join(projectRoot, file)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, content)
}

function compile() {
  const result = spawnSync(process.execPath, ['core/compiler/honovel-build.mjs'], {
    cwd: projectRoot, encoding: 'utf8', timeout: 120_000,
  })
  return { status: result.status, output: `${result.stdout}${result.stderr}${result.error?.message ?? ''}` }
}

try {
  fs.cpSync(path.resolve('core'), path.join(projectRoot, 'core'), { recursive: true })
  fs.symlinkSync(path.resolve('node_modules'), path.join(projectRoot, 'node_modules'), 'junction')
  write('package.json', '{"type":"module"}\n')
  write('tsconfig.build.json', JSON.stringify({
    compilerOptions: {
      target: 'ESNext', module: 'ESNext', moduleResolution: 'Bundler', lib: ['ESNext', 'DOM'],
      strict: true, skipLibCheck: true, experimentalDecorators: true,
      rootDir: '.', outDir: '.honovel',
    },
    include: ['index.ts', 'src/**/*.ts', 'worker-configuration.d.ts'],
  }))
  // The shape of the declarations that `wrangler types` generates.
  write('worker-configuration.d.ts', `
interface ExecutionContext { waitUntil(promise: Promise<unknown>): void }
interface DurableObjectStorage {
  get<T>(key: string): Promise<T | undefined>
  put<T>(key: string, value: T): Promise<void>
  delete(key: string): Promise<boolean>
  deleteAll(): Promise<void>
  transaction<T>(callback: (transaction: DurableObjectStorage) => Promise<T>): Promise<T>
}
interface DurableObjectState { readonly storage: DurableObjectStorage }
declare namespace CloudflareWorkersModule {
  export abstract class WorkerEntrypoint<Env = unknown> {
    protected ctx: ExecutionContext
    protected env: Env
    constructor(ctx: ExecutionContext, env: Env)
  }
  export abstract class DurableObject<Env = unknown> {
    protected ctx: DurableObjectState
    protected env: Env
    constructor(ctx: DurableObjectState, env: Env)
  }
  export abstract class WorkflowEntrypoint<Env = unknown> {
    protected ctx: ExecutionContext
    protected env: Env
    constructor(ctx: ExecutionContext, env: Env)
  }
}
declare module 'cloudflare:workers' {
  export = CloudflareWorkersModule
}
`)
  write('index.ts', `
import { createHonoApp } from './core'
export { SignalingRoom } from './src/runtime/Entrypoints'
export default createHonoApp()
`)
  write('src/runtime/Entrypoints.ts', `
import * as workers from 'cloudflare:workers'
import { DurableObject, DurableObject as RuntimeObject, WorkerEntrypoint, WorkflowEntrypoint } from 'cloudflare:workers'
import { HonovelCacheDurableObject } from '../../core/cloudflare'

export class SignalingRoom extends DurableObject<{ name: string }> {}

export class ExplicitRoom extends DurableObject {
  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env)
  }
}

export abstract class BaseRoom extends RuntimeObject {}
export class IndirectRoom extends BaseRoom {}
export class NamespaceRoom extends workers.DurableObject {}

const AliasedBase = DurableObject
export class AliasedRoom extends AliasedBase {}

export class ApiEntrypoint extends WorkerEntrypoint {}
export class ReportWorkflow extends WorkflowEntrypoint {}
export class CacheRoom extends HonovelCacheDurableObject {}

// Declaring the class without \`export\` and exporting it separately keeps working.
class DetachedRoom extends DurableObject {}
export { DetachedRoom }
`)
  // Ordinary services that only share their names with the runtime classes.
  write('src/services/SameNames.ts', `
export class DurableObject {}

export class WorkerEntrypoint {
  constructor(readonly storage: DurableObject) {}
}

export class WorkflowEntrypoint {}
`)
  write('src/services/Ledger.ts', `
abstract class DurableObject {}
export class Ledger extends DurableObject {}
`)
  const controller = `
import { BaseUrl, Controller, Get, Param } from '../../core'
import { Ledger } from '../services/Ledger'
import { DurableObject, WorkerEntrypoint, WorkflowEntrypoint } from '../services/SameNames'

@BaseUrl('/rooms')
export class RoomController extends Controller {
  constructor(
    private readonly storage: DurableObject,
    private readonly worker: WorkerEntrypoint,
    private readonly workflow: WorkflowEntrypoint,
    private readonly ledger: Ledger,
  ) {
    super()
  }

  @Get('/:code')
  connect(@Param('code') code: string): Response | Promise<Response> {
    const rooms = this.context.env.ROOMS
    return rooms.get(rooms.idFromName(code)).fetch(this.context.req.raw)
  }
}
`
  write('src/controllers/RoomController.ts', controller)

  const compiled = compile()
  assert.equal(compiled.status, 0, compiled.output)

  const application = fs.readFileSync(path.join(projectRoot, '.honovel/app.js'), 'utf8')
  const registered = [...application.matchAll(/container\.register\(M\d+\.(\w+),/g)].map((match) => match[1]).sort()
  assert.deepEqual(registered, ['DurableObject', 'Ledger', 'RoomController', 'WorkerEntrypoint', 'WorkflowEntrypoint'],
    'Only ordinary services and controllers may become DI providers.')
  assert.match(fs.readFileSync(path.join(projectRoot, '.honovel/index.js'), 'utf8'), /export \{ SignalingRoom \}/)

  write('src/controllers/RoomController.ts', controller
    .replace("import { Ledger }", "import { SignalingRoom } from '../runtime/Entrypoints'\nimport { Ledger }")
    .replace('private readonly ledger: Ledger,', 'private readonly ledger: Ledger,\n    private readonly room: SignalingRoom,'))
  const rejected = compile()
  assert.notEqual(rejected.status, 0, 'A Durable Object must not be injectable.')
  assert.match(rejected.output, /Dependency SignalingRoom could not be registered as a DI service/)

  console.log('[Honovel] Cloudflare runtime entrypoint discovery check passed.')
} finally {
  fs.rmSync(projectRoot, { recursive: true, force: true })
}
