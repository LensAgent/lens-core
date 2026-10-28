import { fixturePair } from './helpers/access.mjs'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ExecutorClient, executorCapabilities, verifySharedWorkspace } from '../src/adapters/executor.ts'
import { createServer } from '../src/http/server.ts'
import { revertCapabilities } from '../src/adapters/revert.ts'
import { claimsConflict } from '../src/runtime/capabilities.ts'
import { Scheduler } from '../src/runtime/scheduler.ts'
import { LspPool } from '../src/adapters/lsp.ts'

const { AbortController } = globalThis

test('remote writes, commands and revert conflict across OS paths, aliases and workspaces', async () => {
  const capabilities = [...executorCapabilities({}), ...revertCapabilities({}, {})]
  const claims = (id, path) => capabilities.find(entry => entry.definition.id === id).claims({ projectId: 'project', workspaceId: path, workspacePaths: [path], arguments: { path, cwd: path, call_ids: ['call'] } })
  const reads = ['C:\\work\\A.txt', '/work/a.txt', '/alias/a.txt'].map(path => claims('read_file', path))
  for (const operation of ['edit_file', 'patch_file', 'terminal_command_run', 'revert_call']) {
    for (const read of reads) assert.equal(claimsConflict(claims(operation, '/different/workspace'), read), true)
  }
  assert.equal(claimsConflict(reads[0], reads[1]), false)
  const scheduler = new Scheduler({ instanceMax: 4, perStepMax: 4, perAdapterMax: 4 })
  const started = []
  await scheduler.acquire('writer', 'executor', null, claims('edit_file', '/alias'), () => started.push('write'))
  const pending = scheduler.acquire('reader', 'executor', null, reads[0], () => started.push('read'))
  assert.deepEqual(started, ['write'])
  scheduler.release('writer')
  await pending
  assert.deepEqual(started, ['write', 'read'])
  scheduler.close()
})

test('shared workspace probe verifies actual bytes and removes all temporary files', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lens-shared-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await verifySharedWorkspace(root, async (path, expected) => (await readFile(path, 'utf8')) === expected)
  assert.deepEqual(await readdir(root), [])
  await assert.rejects(verifySharedWorkspace(root, async () => false), { code: 'SHARED_WORKSPACE_REQUIRED' })
  assert.deepEqual(await readdir(root), [])
  await assert.rejects(verifySharedWorkspace(root, async () => { throw new Error('remote unavailable') }), /remote unavailable/)
  assert.deepEqual(await readdir(root), [])
})

test('LSP refuses unverified remote paths before resolving or spawning locally', async () => {
  const pool = new LspPool({ fixture: { command: 'must-not-start' } }, async () => { throw new Error('shared filesystem not verified') })
  await assert.rejects(pool.request('fixture', ['remote-only-path'], 'one', 'workspace/symbol', {}, new AbortController().signal), /not verified/)
  await pool.close()
})

test('local probe creation failures are shared-workspace errors before any remote read', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lens-probe-failure-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'file')
  await writeFile(file, 'not a directory')
  let reads = 0
  for (const path of [join(root, 'missing'), file]) {
    await assert.rejects(verifySharedWorkspace(path, async () => { reads++; return true }), { code: 'SHARED_WORKSPACE_REQUIRED', status: 409 })
  }
  assert.equal(reads, 0)
  assert.deepEqual(await readdir(root), ['file'])
})

test('HTTP classifies actual shared probes separately from Executor transport failures', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lens-probe-http-'))
  const config = { current: { config: { tls: { enabled: false }, listen: { host: '127.0.0.1' }, executor: { address: '127.0.0.1:1', sharedFilesystem: true } } } }
  const executor = await ExecutorClient.create(root, config)
  const initialEntries = await readdir(root)
  let mode = 'missing', reads = 0
  // Stub only RPC: validation, shared-path tracking and local probe I/O remain real.
  t.mock.method(executor, 'call', async (method, input) => {
    if (method === 'validateWorkspacePaths') return { resolved_paths: input.workspace_paths }
    assert.equal(method, 'readFile')
    reads++
    if (mode === 'outage') throw new Error('transport unavailable')
    return { content: mode === 'mismatch' ? 'different filesystem' : await readFile(input.path, 'utf8') }
  })
  const app = createServer({ config, executor,
    pair: fixturePair(),
    store: { getProject: () => ({ id: 'project' }), createProject: () => ({ id: 'created' }) },
    runtime: () => ({}), defaultProjectId: 'project', observability: { record() {} }, ready: () => ({ mode: 'full', blockers: [] })
  })
  try {
    for (const [scenario, status, code] of [['missing', 409, 'SHARED_WORKSPACE_REQUIRED'], ['mismatch', 409, 'SHARED_WORKSPACE_REQUIRED'], ['outage', 503, 'EXECUTOR_UNAVAILABLE'], ['success', 201, undefined]]) {
      mode = scenario
      const path = mode === 'missing' ? join(root, 'missing') : root
      const response = await app.inject({ method: 'POST', url: '/api/v1/projects', payload: { name: 'test', workspace_paths: [path] } })
      assert.equal(response.statusCode, status, response.body)
      assert.equal(response.json().error?.code, code)
      assert.equal(executor.sharedWorkspace(path), mode === 'success')
      if (mode === 'missing') assert.equal(reads, 0)
      assert.deepEqual(await readdir(root), initialEntries)
    }
  } finally { await app.close(); executor.close(); await rm(root, { recursive: true, force: true }) }
})
