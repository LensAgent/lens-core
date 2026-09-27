import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Observability } from '../src/runtime/observability.ts'
import { Store } from '../src/store/store.ts'
import { openDatabase } from '../src/store/database.ts'
import { EventBus } from '../src/runtime/events.ts'
import { createServer } from '../src/http/server.ts'

test('log queue and metric series are bounded and sink failures remain visible without content', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lens-observability-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await writeFile(join(root, 'blocked'), 'not a directory')
  const observer = new Observability(root, { logs: { enabled: true, path: 'blocked/events.log', maxFileBytes: 10000, maxFiles: 2, retentionDays: 1, maxQueuedRecords: 2, maxQueuedBytes: 1024 }, traces: { capacity: 10 } })
  for (let i = 0; i < 100; i++) observer.record('call', 'execute', 'failed', 0, { error_code: 'FIXTURE', content: 'private fixture', authorization: 'private fixture' })
  assert.ok(observer.status().queued_records <= 2)
  assert.ok(observer.status().queued_bytes <= 1024)
  assert.ok(observer.metrics().includes('lens_log_records_dropped'))
  for (let i = 0; i < 3000; i++) observer.increment(`untrusted_${i}`)
  assert.ok(observer.status().metric_series <= 1025)
  await observer.close()
  assert.equal(observer.status().queued_records, 0)
  assert.ok(observer.status().last_write_error)
  assert.ok(!JSON.stringify(observer.logs(10)).includes('private fixture'))
  assert.equal(observer.agentOps(100).length, 10)
})

test('Store records Call and Run lifecycle and derives waiting without hiding active siblings', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lens-state-observation-'))
  const observer = new Observability(root, {})
  const events = new EventBus('test', { maxBufferedEvents: 100, maxBufferedBytes: 100000 }, () => 0)
  const store = new Store(openDatabase(root, 'test.db'), events, undefined, observer)
  t.after(async () => { await store.close(); await observer.close(); await rm(root, { recursive: true, force: true }) })
  const project = store.createProject('test', [root])
  const workspace = store.listWorkspaces(project.id)[0]
  const task = store.createTask(project.id, 'test')
  const session = store.createSession(project.id, task.id, 'test')
  const agent = store.createAgent(project.id, { taskId: task.id, sessionId: session.id, workspaceId: workspace.id, name: 'test', model: 'openai/gpt-5', modelReasoningEffort: 'none', policyPreset: 'Read', capabilities: {}, loadedCapabilities: [] })
  store.enqueueMessage(project.id, agent.id, 'private prompt fixture')
  const run = store.claimRun(project.id, agent.id)
  store.consumePendingForStep(project.id, run.step.id)
  const waiting = store.createCall(project.id, { workspaceId: workspace.id, agentId: agent.id, stepId: run.step.id, source: 'user', capabilityId: 'ask_user', arguments: { secret: 'private call fixture' }, state: 'WAITING', waitReason: 'user_input', effect: 'read_only' })
  assert.equal(store.getRun(project.id, run.run.id).phase, 'WAITING_USER')
  assert.equal(store.getSession(project.id, session.id).status, 'waiting')
  assert.equal(store.sessionSnapshot(project.id, session.id).steps[0].stream_closed, true)
  const other = store.createCall(project.id, { workspaceId: workspace.id, agentId: agent.id, stepId: run.step.id, source: 'user', capabilityId: 'echo', arguments: {}, state: 'QUEUED', effect: 'read_only' })
  store.startCall(project.id, other.id)
  assert.equal(store.getRun(project.id, run.run.id).phase, 'TOOLS_RUNNING')
  assert.equal(store.getSession(project.id, session.id).status, 'running')
  store.completeCall(project.id, other.id, 'success', 'private output fixture')
  assert.equal(store.getRun(project.id, run.run.id).phase, 'WAITING_USER')
  store.cancelAgent(project.id, agent.id)
  assert.equal(store.getCall(project.id, waiting.id).state, 'TERMINAL')
  const records = observer.agentOps(100)
  assert.ok(records.some(row => row.component === 'call' && row.outcome === 'cancelled'))
  assert.ok(records.some(row => row.component === 'agent' && row.operation === 'run'))
  assert.ok(!JSON.stringify(records).includes('private '))
})

test('unmatched URLs share one metric operation instead of generating unbounded route names', async t => {
  const observer = new Observability('.', {})
  const app = createServer({ config: { current: { config: { tls: { enabled: false } } } }, pair: { authorize: async () => ({ clientId: 'fixture', strongTrust: true }) }, store: { getProject: () => ({ id: 'project' }) }, runtime: () => ({}), defaultProjectId: 'project', observability: observer, ready: () => ({ mode: 'full', blockers: [] }) })
  t.after(() => app.close())
  for (let i = 0; i < 100; i++) await app.inject({ url: `/missing-${i}` })
  assert.ok(observer.status().metric_series <= 2)
  assert.ok(observer.logs(100).every(record => record.operation === 'unmatched'))
})
