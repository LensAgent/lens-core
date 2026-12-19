import assert from 'node:assert/strict'
import { mkdtemp, realpath, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { parse } from 'jsonc-parser'
import { launchCore } from '../src/core/host.ts'
import { LensError } from '../src/core/domain.ts'
import { ExecutorClient } from '../src/adapters/executor.ts'
import { Store } from '../src/store/store.ts'
import { ProjectRuntimes } from '../src/runtime/projects.ts'
import { Observability } from '../src/runtime/observability.ts'
const { URL, fetch } = globalThis

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'lens-host-')))
  let launched
  t.after(async () => {
    await launched?.close().catch(() => {})
    await rm(root, { recursive: true, force: true })
  })
  const listener = createServer()
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve))
  const port = listener.address().port
  await new Promise(resolve => listener.close(resolve))
  const config = parse(await readFile(new URL('../config/lens.example.jsonc', import.meta.url), 'utf8'))
  config.listen = { host: '127.0.0.1', port }
  config.observability.logs.enabled = false
  config.persistence.eventLog.enabled = false
  config.shutdown = { graceMs: 100 }
  t.mock.method(ExecutorClient.prototype, 'health', async () => ({}))
  const launch = async () => {
    await writeFile(join(root, 'lens.jsonc'), JSON.stringify(config))
    launched = await launchCore({ installRoot: root, configPath: 'lens.jsonc' })
    return launched
  }
  return { root, config, launch }
}

test('startup TLS failure closes resources already created and keeps original error', async t => {
  const f = await fixture(t)
  f.config.tls = { enabled: true, keyFile: 'missing-key', certFile: 'missing-cert' }
  let readInstance, executorClosed = false
  const recover = Store.prototype.recover
  t.mock.method(Store.prototype, 'recover', function () { readInstance = () => this.instance(); return recover.call(this) })
  const close = ExecutorClient.prototype.close
  t.mock.method(ExecutorClient.prototype, 'close', function () { executorClosed = true; close.call(this) })
  await assert.rejects(f.launch(), { code: 'ENOENT' })
  assert.equal(executorClosed, true)
  assert.throws(() => readInstance(), /not open|closed/i)
  f.config.tls.enabled = false
  await (await f.launch()).close()
})

test('another Core cannot recover the same database even with a different listen port', async t => {
  const f = await fixture(t)
  const runtime = await f.launch()
  const originalPort = f.config.listen.port
  f.config.listen.port = 1
  let recoveries = 0
  const recover = Store.prototype.recover
  t.mock.method(Store.prototype, 'recover', function () { recoveries++; return recover.call(this) })
  await assert.rejects(f.launch(), { code: 'CORE_ALREADY_RUNNING' })
  assert.equal(recoveries, 0, 'the second runtime must fail before touching recovery state')
  await runtime.close()
  f.config.listen.port = originalPort
  await (await f.launch()).close()
  assert.equal(recoveries, 1)
})

for (const mode of ['reject', 'hang']) test(`shutdown ${mode} still closes later resources and rejects the shared close promise`, async t => {
  const f = await fixture(t)
  const runtime = await f.launch()
  let storeClosed = false, logsClosed = false
  const runtimeClose = ProjectRuntimes.prototype.close
  t.mock.method(ProjectRuntimes.prototype, 'close', async function () {
    await runtimeClose.call(this)
    if (mode === 'hang') await new Promise(() => {})
    else throw new Error('failed close')
  })
  const storeClose = Store.prototype.close
  t.mock.method(Store.prototype, 'close', async function () { storeClosed = true; await storeClose.call(this) })
  const logClose = Observability.prototype.close
  t.mock.method(Observability.prototype, 'close', async function () { logsClosed = true; await logClose.call(this) })
  const first = runtime.close()
  assert.equal(runtime.close(), first)
  await assert.rejects(first, /cleanup failed/)
  assert.equal(storeClosed, true)
  assert.equal(logsClosed, true)
})

test('shutdown awaits durable Store close beyond the runtime drain budget', async t => {
  const f = await fixture(t)
  const runtime = await f.launch()
  const storeClose = Store.prototype.close
  let finished = false
  t.mock.method(Store.prototype, 'close', async function () {
    await delay(f.config.shutdown.graceMs + 25)
    await storeClose.call(this)
    finished = true
  })
  await runtime.close()
  assert.equal(finished, true)
  await (await f.launch()).close()
})

test('Pair file recovery clears the startup blocker through the existing watcher', async t => {
  const f = await fixture(t)
  f.config.shutdown.graceMs = 2000
  const pairPath = join(f.root, 'config', 'pair.json')
  await mkdir(join(f.root, 'config'))
  await writeFile(pairPath, 'invalid')
  const runtime = await f.launch()
  t.after(() => runtime.close())
  assert.equal((await fetch(`${runtime.url}/health/ready`)).status, 503)
  await writeFile(pairPath, '{"schema_version":2,"revision":0,"clients":[]}')
  let status
  for (let i = 0; i < 50; i++) {
    status = (await fetch(`${runtime.url}/health/ready`)).status
    if (status === 200) break
    await delay(20)
  }
  assert.equal(status, 200)
})

for (const unavailable of ['remote', 'local']) test(`an unavailable ${unavailable} Executor does not block Core readiness or unrelated API access`, async t => {
  const f = await fixture(t)
  f.config.localExecutor = { address: '127.0.0.1:55052', identityPath: 'config/local-identity.json' }
  const probes = []
  t.mock.method(ExecutorClient.prototype, 'health', async function () {
    const endpoint = this.endpoint.address === f.config.localExecutor.address ? 'local' : 'remote'
    probes.push(endpoint)
    if (endpoint === unavailable) throw new Error('endpoint offline')
    return { state_id: endpoint }
  })
  const runtime = await f.launch()
  assert.deepEqual(probes.sort(), ['local', 'remote'])
  assert.equal((await fetch(`${runtime.url}/health/ready`)).status, 200)
  // An unpaired request still reaches ingress authorization instead of a global 503.
  assert.notEqual((await fetch(`${runtime.url}/api/v1/executors`)).status, 503)
})

for (const matches of [true, false]) test(`shared Skill discovery rechecks a pending Executor after first pairing (matching bytes: ${matches})`, async t => {
  const f = await fixture(t)
  f.config.executor.sharedFilesystem = true
  const dir = join(f.root, 'workspace', '.agents', 'skills', 'monthly-close')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'SKILL.md'), '---\nname: monthly-close\ndescription: Verify totals\n---\nCheck each row.')
  let paired = false, probes = 0, runtime
  t.mock.method(ExecutorClient.prototype, 'call', async (method, request) => {
    assert.equal(method, 'readFile')
    probes++
    if (!paired) throw new LensError('EXECUTOR_PAIR_PENDING', 503, 'Awaiting approval')
    assert.equal(request.full_access, false)
    return { content: matches ? await readFile(request.path, 'utf8') : 'different filesystem' }
  })
  const get = ProjectRuntimes.prototype.get
  t.mock.method(ProjectRuntimes.prototype, 'get', function (id) {
    runtime = get.call(this, id)
    return runtime
  })
  await f.launch()
  assert.deepEqual(runtime.skillDiscovery().unsharedExecutors, ['remote'])
  assert.equal(probes, 1)
  await runtime.agents.refreshCapabilities()
  assert.equal(runtime.skillDiscovery().available, false)
  paired = true
  await Promise.all([runtime.agents.refreshCapabilities(), runtime.ensureSkills(true)])
  assert.equal(runtime.skillDiscovery().available, matches)
  assert.deepEqual(runtime.registry.discoveredSkills().map(item => item.id), matches ? ['skill:monthly-close'] : [])
  await runtime.agents.refreshCapabilities()
  assert.equal(probes, 3, 'concurrent refreshes share a probe and only pending pairing defers it')
})

test('CLI exits nonzero when runtime shutdown fails', async t => {
  const f = await fixture(t)
  await mkdir(join(f.root, 'config'))
  await writeFile(join(f.root, 'config', 'lens.jsonc'), JSON.stringify(f.config))
  const { spawn } = await import('node:child_process')
  const { once } = await import('node:events')
  const { default: process } = await import('node:process')
  const source = `
    const { ExecutorClient } = await import(${JSON.stringify(new URL('../src/adapters/executor.ts', import.meta.url).href)});
    const { ProjectRuntimes } = await import(${JSON.stringify(new URL('../src/runtime/projects.ts', import.meta.url).href)});
    const { run } = await import(${JSON.stringify(new URL('../src/entry/run.ts', import.meta.url).href)});
    ExecutorClient.prototype.health = async () => ({});
    const close = ProjectRuntimes.prototype.close;
    ProjectRuntimes.prototype.close = async function () { await close.call(this); throw new Error('fixture close failure'); };
    await run('node'); process.emit('SIGTERM');
  `
  const child = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), '--input-type=module', '-e', source], { cwd: f.root, stdio: 'ignore' })
  t.after(() => { if (child.exitCode === null) child.kill() })
  const [code] = await once(child, 'exit')
  assert.equal(code, 1)
})
