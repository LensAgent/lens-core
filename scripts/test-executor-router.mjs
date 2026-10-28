import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ExecutorRouter } from '../src/adapters/executor-router.ts'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/store/store.ts'
import { openDatabase } from '../src/store/database.ts'
import { EventBus } from '../src/runtime/events.ts'

function fixture() {
  const calls = []
  const store = {
    getWorkspace(project, id) {
      if (project !== 'p' || !['l', 'r'].includes(id)) throw new Error('Workspace not in Project')
      return { workspace_id: id, executor_id: id === 'l' ? 'local' : 'remote', paths: ['C:/same-path'] }
    },
    listWorkspaces(project) { return ['l', 'r'].map(id => this.getWorkspace(project, id)) }
  }
  const endpoint = id => ({
    execute: async invocation => { calls.push({ id, ...invocation }); return { content: { endpoint: id } } },
    health: async () => ({ state_id: id, uptime: Math.random() })
  })
  const router = new ExecutorRouter(store, endpoint('remote'), endpoint('local'))
  const invocation = { projectId: 'p', workspaceId: 'l', capabilityId: 'read_file', arguments: { path: 'file.txt' }, workspacePaths: ['ignored'], fullAccess: true }
  return { router, calls, invocation }
}

test('identical paths route by persisted Workspace endpoint, not path syntax', async () => {
  const { router, calls, invocation } = fixture()
  await router.execute(invocation)
  await router.execute({ ...invocation, arguments: { path: 'file.txt', source_workspace_id: 'r' } })
  assert.deepEqual(calls.map(call => call.id), ['local', 'remote'])
  assert.equal(calls[0].fullAccess, true)
  assert.equal(calls[1].fullAccess, false)
  assert.equal(calls[1].workspaceId, 'r')
  assert.deepEqual(calls[1].workspacePaths, ['C:/same-path'])
})

test('cross-Workspace reads enforce Project ownership and never permit writes or commands', async () => {
  const { router, calls, invocation } = fixture()
  for (const capabilityId of ['edit_file', 'patch_file', 'terminal_command_run']) {
    await assert.rejects(router.execute({ ...invocation, capabilityId, arguments: { source_workspace_id: 'r' } }), { code: 'WORKSPACE_WRITE_DENIED' })
  }
  await assert.rejects(router.execute({ ...invocation, arguments: { source_workspace_id: 'foreign' } }), /not in Project/)
  assert.equal(calls.length, 0)
})

test('PDF reads use the selected source Workspace without widening authorization', async () => {
  const { router, calls, invocation } = fixture()
  const authorization = { clientId: 'pdf-reader', authEpoch: 1, policyRevision: 1, permissions: ['file.read'], projectIds: ['p'] }
  await router.execute({ ...invocation, authorization, capabilityId: 'read_pdf', arguments: { path: 'report.pdf', extract_tables: true, source_workspace_id: 'r' } })
  assert.equal(calls[0].id, 'remote')
  assert.equal(calls[0].workspaceId, 'r')
  assert.equal(calls[0].fullAccess, false)
  assert.deepEqual(calls[0].authorization, authorization)
  assert.deepEqual(calls[0].arguments, { path: 'report.pdf', extract_tables: true, source_workspace_id: 'r' })
  await assert.rejects(router.execute({ ...invocation, authorization, capabilityId: 'read_pdf', arguments: { path: 'report.pdf', source_workspace_id: 'foreign' } }), /not in Project/)
  assert.equal(calls.length, 1)
})

test('local endpoint fails closed and cleanup identity is stable across health requests', async () => {
  const { router } = fixture()
  assert.deepEqual(await router.health(), await router.health())
  assert.throws(() => new ExecutorRouter({}, {}).endpoint('local'), { code: 'LOCAL_EXECUTOR_NOT_CONFIGURED' })
  const reads = router.capabilities().find(item => item.definition.id === 'read_file')
  assert.equal(reads.definition.inputSchema.properties.source_workspace_id.type, 'string')
  assert.equal(router.capabilities().find(item => item.definition.id === 'list_workspaces').definition.loadMode, 'eager')
})

test('Workspace endpoint bindings persist across reopening and legacy callers stay remote', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lens-workspace-endpoints-'))
  let store
  t.after(async () => { await store?.close(); await rm(root, { recursive: true, force: true }) })
  const open = () => new Store(openDatabase(root, 'test.db'), new EventBus('test', { maxBufferedEvents: 10, maxBufferedBytes: 100000 }, () => 0))
  store = open()
  const project = store.createProject('local business', ['C:/same'], 'local')
  const local = store.listWorkspaces(project.id)[0]
  const remote = store.createWorkspace(project.id, 'remote sources', ['C:/same'], false)
  const named = store.createWorkspace(project.id, 'procurement', ['D:/Shared'], false, 'procurement-server')
  assert.equal(named.executor_id, 'procurement-server')
  assert.equal(local.executor_id, 'local')
  assert.equal(remote.executor_id, 'remote')
  await store.close()
  store = open()
  assert.equal(store.getWorkspace(project.id, local.id).executor_id, 'local')
  assert.equal(store.getWorkspace(project.id, remote.id).executor_id, 'remote')
  assert.equal(store.getWorkspace(project.id, named.id).executor_id, 'procurement-server')
})

test('named Executors route exactly and missing IDs fail closed', async () => {
  const { router, invocation } = fixture()
  const calls = []
  const store = { getWorkspace: () => ({ executor_id: 'procurement', paths: ['D:/Shared'] }) }
  const named = new ExecutorRouter(store, router.remote, router.local, new Map([['procurement', { execute: async input => { calls.push(input); return { content: {} } } }]]))
  await named.execute(invocation)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].workspacePaths, ['D:/Shared'])
  assert.throws(() => named.endpoint('removed-server'), { code: 'EXECUTOR_NOT_CONFIGURED' })
})

test('cleanup checks only its Workspace endpoints once and starts independent probes together', async () => {
  const bindings = { r1: 'remote', r2: 'remote', l: 'local' }
  const store = { workspaceOwner: () => ({ projectId: 'p' }), getWorkspace: (_, id) => ({ executor_id: bindings[id] }) }
  const started = []
  const release = []
  const endpoint = id => ({ health: () => {
    started.push(id)
    return new Promise(resolve => release.push(() => resolve({ state_id: id })))
  } })
  const router = new ExecutorRouter(store, endpoint('remote'), endpoint('local'), new Map([['unrelated', { health: () => assert.fail('unrelated endpoint') }]]))
  const checking = router.forWorkspaces(['r1', 'r2', 'l', 'r1'])
  assert.deepEqual(started.sort(), ['local', 'remote'])
  release.forEach(resolve => resolve())
  const checked = await checking
  assert.match(checked.stateId, /^workspace-v1:/)
  assert.deepEqual(checked.workspaceBindings, { l: 'local', r1: 'remote', r2: 'remote' })
})

test('cleanup rejects rebinding both during identity lookup and before deleting history', async () => {
  let binding = 'remote'
  const store = { workspaceOwner: () => ({ projectId: 'p' }), getWorkspace: () => ({ executor_id: binding }) }
  let rebindDuringHealth = true
  const remote = { health: async () => {
    if (rebindDuringHealth) binding = 'local'
    return { state_id: 'remote-state' }
  }, deleteCallHistory: () => assert.fail('rebound history must not be deleted') }
  const router = new ExecutorRouter(store, remote, { health: async () => ({ state_id: 'local-state' }), deleteCallHistory: () => assert.fail('replacement endpoint') })
  await assert.rejects(router.forWorkspaces(['workspace']), { code: 'EXECUTOR_STATE_CHANGED' })
  binding = 'remote'
  rebindDuringHealth = false
  const checked = await router.forWorkspaces(['workspace'])
  binding = 'local'
  await assert.rejects(checked.deleteCallHistory('workspace', ['call']), { code: 'EXECUTOR_STATE_CHANGED' })
})

test('an endpoint failure stays local to its Workspace and the next call can recover', async () => {
  const { router, invocation } = fixture()
  let online = false
  router.local.execute = async () => { if (!online) throw new Error('local offline'); return { content: { recovered: true } } }
  await assert.rejects(router.execute(invocation), /local offline/)
  assert.deepEqual((await router.execute({ ...invocation, workspaceId: 'r' })).content, { endpoint: 'remote' })
  online = true
  assert.deepEqual((await router.execute(invocation)).content, { recovered: true })
})
