import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { URL } from 'node:url'
import { openDatabase } from '../src/store/database.ts'
import { Store } from '../src/store/store.ts'
import { EventBus } from '../src/runtime/events.ts'
import { resolveProfile } from '../src/runtime/profile.ts'
import { createServer } from '../src/http/server.ts'
import { fixturePair } from './helpers/access.mjs'
import { parse } from 'jsonc-parser'

test('turn effect inventory preserves uncertainty, ownership and pagination', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lens-turn-effects-'))
  const db = openDatabase(root, 'test.db')
  const store = new Store(db, new EventBus('test', { maxBufferedEvents: 100, maxBufferedBytes: 1000000 }, () => 0))
  t.after(async () => { await store.close(); await rm(root, { recursive: true, force: true }) })
  const project = store.createProject('project', [root])
  const other = store.createProject('other', [root])
  const workspace = store.defaultWorkspace(project.id)
  const task = store.createTask(project.id, 'task')
  const session = store.createSession(project.id, task.id, 'session')
  const createAgent = name => store.createAgent(project.id, { taskId: task.id, sessionId: session.id, name,
    model: 'fixture/model', modelReasoningEffort: 'none', policyPreset: 'Read', capabilities: {}, loadedCapabilities: [] })
  const agent = createAgent('agent')
  store.enqueueMessage(project.id, agent.id, 'inspect')
  const run = store.claimRun(project.id, agent.id)
  const group = run.step.turn_group_id
  const call = (capabilityId, effect, parentCallId, attemptId) => store.createCall(project.id, {
    workspaceId: workspace.id, agentId: agent.id, stepId: run.step.id, source: parentCallId ? 'program' : 'llm',
    ...(parentCallId ? { parentCallId } : {}), ...(attemptId ? { attemptId } : {}), capabilityId, arguments: {}, effect, state: 'QUEUED'
  })
  const finish = (entry, outcome = 'success') => { store.startCall(project.id, entry.id); store.completeCall(project.id, entry.id, outcome, {}) }
  const file = call('edit_file', 'workspace_write'); finish(file)
  const external = call('send_request', 'external'); finish(external)
  const failed = call('patch_file', 'workspace_write'); finish(failed, 'failed')
  const pending = call('run_command', 'full')
  const read = call('read_file', 'read_only'); finish(read)
  const profile = resolveProfile({})
  const attempt = store.createAttempt(project.id, { agentId: agent.id, stepId: run.step.id, kind: 'agent', model: 'fixture/model',
    profileId: profile.id, profileVersion: profile.value.version, profileDigest: profile.digest, configDigest: 'fixture',
    contextRevision: store.getAgent(project.id, agent.id).context_revision, request: {}, preparation: {},
    capabilities: ['programmatic_tool_run', 'patch_file'].map(id => ({ id, schema: { type: 'object' } })) })
  const coordinator = call('programmatic_tool_run', 'full', undefined, attempt.id)
  store.startCall(project.id, coordinator.id)
  const nested = call('patch_file', 'workspace_write', coordinator.id, attempt.id); finish(nested)
  store.completeCall(project.id, coordinator.id, 'success', {})

  const items = []
  let cursor
  do {
    const page = store.turnSideEffects(project.id, agent.id, group, { limit: 2, ...(cursor ? { cursor } : {}) })
    assert.equal(page.group_state, 'OPEN')
    assert.equal(page.active_run, true)
    assert.equal(page.inventory, 'recorded_calls')
    items.push(...page.items)
    cursor = page.next_cursor
  } while (cursor)
  const classifications = new Map(items.map(item => [item.call_id, item.classification]))
  assert.deepEqual(classifications, new Map([
    [file.id, 'file_candidate'], [external.id, 'other_effect'], [failed.id, 'unknown'], [pending.id, 'pending'],
    [coordinator.id, 'coordinator'], [nested.id, 'file_candidate']
  ]))
  assert.equal(classifications.has(read.id), false)
  assert.equal(items.find(item => item.call_id === nested.id).parent_call_id, coordinator.id)
  assert.throws(() => store.turnSideEffects(other.id, agent.id, group, { limit: 10 }), { code: 'PROJECT_NOT_FOUND' })

  const config = parse(await readFile(new URL('../config/lens.example.jsonc', import.meta.url), 'utf8'))
  const app = createServer({ store, config: { current: { config } }, pair: fixturePair({ permissions: ['project.read'], projectIds: [project.id] }),
    observability: { record() {} }, defaultProjectId: project.id, runtime: () => ({}), ready: () => ({ mode: 'full', blockers: [] }) })
  t.after(() => app.close())
  const url = `/api/v1/agents/${agent.id}/context/turn-groups/${group}/effects?limit=2`
  const response = await app.inject({ url })
  assert.equal(response.statusCode, 200, response.body)
  assert.equal(response.headers['cache-control'], 'no-store')
  assert.equal(response.json().data.items.length, 2)
  assert.ok(response.json().data.next_cursor)
  assert.equal((await app.inject({ url, headers: { 'x-lens-project-id': other.id } })).statusCode, 403)
  const spec = (await app.inject({ url: '/api/v1/openapi.json' })).json()
  const operation = spec.paths['/api/v1/agents/{agent_id}/context/turn-groups/{turn_group_id}/effects'].get
  assert.ok(operation.parameters.some(parameter => parameter.name === 'cursor'))

  const target = createAgent('fork')
  const timestamp = new Date().toISOString()
  db.prepare("INSERT INTO context_turn_groups(id, agent_id, ordinal, kind, state, revision, created_at, completed_at) VALUES (?, ?, 0, 'turn', 'COMPLETE', 0, ?, ?)")
    .run('copied-group', target.id, timestamp, timestamp)
  db.prepare("INSERT INTO context_items(id, agent_id, turn_group_id, turn_group_ordinal, kind, source_id, role, content, ordinal, visible, locked, revision, created_at, updated_at) VALUES (?, ?, ?, 0, 'tool_calls', ?, 'assistant', '[]', 0, 1, 0, 0, ?, ?)")
    .run('copied-item', target.id, 'copied-group', 'copied-item', timestamp, timestamp)
  assert.equal(store.turnSideEffects(project.id, target.id, 'copied-group', { limit: 10 }).inventory, 'unlinked_context')
})
