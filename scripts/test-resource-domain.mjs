import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { executorCapabilities, verifySharedWorkspace } from '../src/adapters/executor.ts'
import { revertCapabilities } from '../src/adapters/revert.ts'
import { claimsConflict } from '../src/runtime/capabilities.ts'
import { Scheduler } from '../src/runtime/scheduler.ts'
import { LspPool } from '../src/adapters/lsp.ts'

const { AbortController } = globalThis

test('remote writes, commands and revert conflict across OS paths, aliases and workspaces', async () => {
  const capabilities = [...executorCapabilities({}), ...revertCapabilities({}, {})]
  const claims = (id, path) => capabilities.find(entry => entry.definition.id === id).claims({ projectId: 'project', workspaceId: path, workspacePaths: [path], arguments: { path, cwd: path, call_ids: ['call'] } })
  const reads = ['C:\\work\\A.txt', '/work/a.txt', '/alias/a.txt'].map(path => claims('read_file', path))
  for (const operation of ['write_file', 'edit_file', 'terminal_command_run', 'revert_call']) {
    for (const read of reads) assert.equal(claimsConflict(claims(operation, '/different/workspace'), read), true)
  }
  assert.equal(claimsConflict(reads[0], reads[1]), false)
  const scheduler = new Scheduler({ instanceMax: 4, perStepMax: 4, perAdapterMax: 4 })
  const started = []
  await scheduler.acquire('writer', 'executor', null, claims('write_file', '/alias'), () => started.push('write'))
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
