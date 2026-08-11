import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { FastifyInstance } from 'fastify'
import { Type } from '@sinclair/typebox'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createHealthOnlyServer,
  createReadinessState,
  createServer
} from '../../apps/server/src/http/server.js'
import { identifyClient } from '../../apps/server/src/modules/access/client-identity.js'
import { PairStore } from '../../apps/server/src/modules/access/pair-store.js'
import { AgentRuntime } from '../../apps/server/src/modules/agent/runtime.js'
import { createCapabilityAdapterManifest } from '../../apps/server/src/modules/adapters/manifests.js'
import { registerCoreCapabilities } from '../../apps/server/src/modules/capability/core.js'
import { CapabilityRegistry } from '../../apps/server/src/modules/capability/registry.js'
import { ConfigRuntime } from '../../apps/server/src/modules/config/runtime.js'
import { EventBus } from '../../apps/server/src/modules/events/event-bus.js'
import { DirectCallRuntime } from '../../apps/server/src/modules/execution/direct-call-runtime.js'
import { StructuredLogRecorder } from '../../apps/server/src/modules/observability/structured-log.js'
import { openDatabase } from '../../apps/server/src/modules/store/database.js'
import { LensStore } from '../../apps/server/src/modules/store/store.js'

const temporary: string[] = []
const browserHeaders = {
  'x-lens-client-kind': 'browser',
  'x-lens-browser-fingerprint': 'verified-browser'
}

afterEach(async () => Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true }))))

describe('HTTP contracts', () => {
  it('gates all ingress behind health-only readiness and exposes stable blocker codes', async () => {
    const fixture = await createFixture()
    const readiness = fixture.readiness
    readiness.mode = 'health_only'
    readiness.blocker = { code: 'MIGRATION_FAILED', message: 'The Store migration did not complete.' }
    const blocked = await fixture.app.inject({ method: 'GET', url: '/api/v1/tasks' })
    expect(blocked.statusCode).toBe(503)
    expect(errorCode(blocked.json())).toBe('MIGRATION_FAILED')
    expect(blocked.json()).toMatchObject({
      error: { code: 'MIGRATION_FAILED', message: 'The Store migration did not complete.' }
    })
    const ready = await fixture.app.inject({ method: 'GET', url: '/health/ready' })
    expect(ready.statusCode).toBe(503)
    expect(errorCode(ready.json())).toBe('MIGRATION_FAILED')
    const live = await fixture.app.inject({ method: 'GET', url: '/health/live' })
    expect(live.statusCode).toBe(200)
    expect(dataOf(live.json())).toMatchObject({ status: 'live' })
    readiness.blocker = null
    readiness.mode = 'full'
    const open = await fixture.app.inject({ method: 'GET', url: '/health/ready' })
    expect(open.statusCode).toBe(200)
    expect(dataOf(open.json())).toMatchObject({ status: 'ready' })
    await fixture.close()
  })

  it('serves only health Routes from a health-only listener and never creates TrustedIngress', async () => {
    const fixture = await createFixture()
    const readiness = createReadinessState()
    readiness.blocker = { code: 'PAIR_FILE_INVALID', message: 'The pair file is invalid.' }
    const app = createHealthOnlyServer({
      events: fixture.events,
      readiness
    })
    const unknown = await app.inject({ method: 'GET', url: '/api/v1/tasks', headers: browserHeaders })
    expect(unknown.statusCode).toBe(503)
    expect(errorCode(unknown.json())).toBe('PAIR_FILE_INVALID')
    const ready = await app.inject({ method: 'GET', url: '/health/ready' })
    expect(ready.statusCode).toBe(503)
    expect(errorCode(ready.json())).toBe('PAIR_FILE_INVALID')
    const other = await app.inject({ method: 'GET', url: '/health/other' })
    expect(other.statusCode).toBe(503)
    expect(errorCode(other.json())).toBe('PAIR_FILE_INVALID')
    await app.close()
    await fixture.close()
  })

  it('records unknown clients and admits only a verified device identity', async () => {
    const fixture = await createFixture()
    const unknown = await fixture.app.inject({
      method: 'GET', url: '/api/v1/tasks',
      headers: { ...browserHeaders, 'x-lens-browser-fingerprint': 'unknown-browser' }
    })
    expect(unknown.statusCode).toBe(403)
    expect(errorCode(unknown.json())).toBe('CLIENT_UNVERIFIED')
    const pairDocument = JSON.parse(await readFile(fixture.pairPath, 'utf8')) as {
      readonly clients: readonly Readonly<Record<string, unknown>>[]
    }
    expect(pairDocument.clients).toEqual(expect.arrayContaining([
      expect.objectContaining({ browser_fingerprint: 'unknown-browser', isVerified: false })
    ]))

    const admitted = await fixture.app.inject({ method: 'GET', url: '/api/v1/tasks', headers: browserHeaders })
    expect(admitted.statusCode).toBe(200)
    expect(dataOf(admitted.json())).toMatchObject({ items: [], next_cursor: null })
    await fixture.close()
  })

  it('records HTTP completion, failure, and successful mutation audit events without request bodies', async () => {
    const fixture = await createFixture()
    const created = await fixture.app.inject({
      method: 'POST',
      url: '/api/v1/tasks',
      headers: browserHeaders,
      payload: { title: 'sensitive task title' }
    })
    const failed = await fixture.app.inject({ method: 'GET', url: '/api/v1/unknown', headers: browserHeaders })

    expect(created.statusCode).toBe(201)
    expect(failed.statusCode).toBe(404)
    expect(fixture.logs.records()).toEqual(expect.arrayContaining([
      expect.objectContaining({
        event: 'http.request.completed', method: 'POST', route: '/api/v1/tasks', httpStatus: 201
      }),
      expect.objectContaining({
        event: 'http.mutation.committed', class: 'audit', method: 'POST', route: '/api/v1/tasks'
      }),
      expect.objectContaining({
        event: 'http.request.failed', method: 'GET', httpStatus: 404
      })
    ]))
    expect(JSON.stringify(fixture.logs.records())).not.toContain('sensitive task title')
    await fixture.close()
  })

  it('normalizes an unknown Context build failure without replacing an existing LensError', async () => {
    const fixture = await createFixture()
    const task = await fixture.store.createTask('Context error')
    const agent = await fixture.store.createAgent({
      taskId: String(task.task_id),
      name: 'Agent',
      defaults: {
        model: fixture.config.current.roles.agent.model,
        modelReasoningEffort: fixture.config.current.roles.agent.modelReasoningEffort,
        policyPreset: fixture.config.current.roles.agent.policyPreset ?? 'Read'
      },
      definitions: fixture.registry.snapshotsForNewAgent()
    })
    vi.spyOn(fixture.store, 'contextPreview').mockImplementation(() => {
      throw new Error('Sensitive internal Context failure.')
    })

    try {
      fixture.agentRuntime.previewContextBuild(String(agent.agent_id), 0)
      throw new Error('Expected Context build failure.')
    } catch (error) {
      expect(error).toMatchObject({ code: 'CONTEXT_BUILD_FAILED', httpStatus: 500 })
      expect(error).not.toMatchObject({ safeMessage: 'Sensitive internal Context failure.' })
    }
    await fixture.close()
  })

  it('enforces wire formats, UTF-8 byte limits, Idempotency-Key precedence, and body limits', async () => {
    const fixture = await createFixture()
    const missingKey = await fixture.app.inject({
      method: 'POST', url: '/api/v1/calls', headers: browserHeaders, payload: {}
    })
    expect(missingKey.statusCode).toBe(428)
    expect(errorCode(missingKey.json())).toBe('DIRECT_REQUEST_KEY_REQUIRED')

    const oversizedUtf8 = await fixture.app.inject({
      method: 'POST', url: '/api/v1/config/validate', headers: browserHeaders,
      payload: { content: '😀'.repeat(600_000) }
    })
    expect(oversizedUtf8.statusCode).toBe(400)
    expect(errorCode(oversizedUtf8.json())).toBe('SCHEMA_INVALID')

    const bodyLimit = await fixture.app.inject({
      method: 'POST', url: '/api/v1/config/validate', headers: browserHeaders,
      payload: { content: '😀'.repeat(1_100_000) }
    })
    expect(bodyLimit.statusCode).toBe(413)
    expect(errorCode(bodyLimit.json())).toBe('REQUEST_TOO_LARGE')

    const taskResponse = await fixture.app.inject({
      method: 'POST', url: '/api/v1/tasks', headers: browserHeaders, payload: { title: 'Schema task' }
    })
    const task = dataOf(taskResponse.json())
    const invalidModel = await fixture.app.inject({
      method: 'POST', url: `/api/v1/tasks/${stringField(task, 'task_id')}/agents`, headers: browserHeaders,
      payload: { name: 'Agent', model_reference: 'openai/model with space' }
    })
    expect(invalidModel.statusCode).toBe(400)
    expect(errorCode(invalidModel.json())).toBe('SCHEMA_INVALID')

    const invalidEffort = await fixture.app.inject({
      method: 'POST', url: `/api/v1/tasks/${stringField(task, 'task_id')}/agents`, headers: browserHeaders,
      payload: { name: 'Agent', model_reasoning_effort: 'high effort' }
    })
    expect(invalidEffort.statusCode).toBe(400)
    expect(errorCode(invalidEffort.json())).toBe('SCHEMA_INVALID')

    const invalidUtc = await fixture.app.inject({
      method: 'POST', url: `/api/v1/tasks/${stringField(task, 'task_id')}/archive`, headers: browserHeaders,
      payload: { expected_revision: numberField(task, 'revision'), purge_after: '2026-08-11T12:00:00+08:00' }
    })
    expect(invalidUtc.statusCode).toBe(400)
    expect(errorCode(invalidUtc.json())).toBe('SCHEMA_INVALID')
    await fixture.close()
  })

  it('returns ErrorEnvelope for unknown Routes, unsupported methods, and invalid SSE input', async () => {
    const fixture = await createFixture()
    const missing = await fixture.app.inject({ method: 'GET', url: '/api/v1/unknown', headers: browserHeaders })
    expect(missing.statusCode).toBe(404)
    expect(errorCode(missing.json())).toBe('ROUTE_NOT_FOUND')

    const method = await fixture.app.inject({ method: 'PUT', url: '/health/live' })
    expect(method.statusCode).toBe(405)
    expect(errorCode(method.json())).toBe('METHOD_NOT_ALLOWED')
    expect(method.headers.allow).toContain('GET')

    const query = await fixture.app.inject({
      method: 'GET', url: '/api/v1/events?unexpected=true', headers: browserHeaders
    })
    expect(query.statusCode).toBe(400)
    expect(errorCode(query.json())).toBe('SCHEMA_INVALID')

    const invalidEventId = await fixture.app.inject({
      method: 'GET', url: '/api/v1/events',
      headers: { ...browserHeaders, 'last-event-id': 'contains whitespace' }
    })
    expect(invalidEventId.statusCode).toBe(400)
    expect(errorCode(invalidEventId.json())).toBe('SCHEMA_INVALID')
    await fixture.close()
  })

  it('exposes the fixed core Access contract through Health and Snapshot', async () => {
    const fixture = await createFixture()
    const ready = await fixture.app.inject({ method: 'GET', url: '/health/ready' })
    expect(ready.statusCode).toBe(200)
    expect(dataOf(ready.json())).toMatchObject({
      access_contract: {
        provider: 'core',
        mode: 'device_allowlist',
        compatibility_deviations: []
      }
    })
    const snapshot = await fixture.app.inject({
      method: 'GET',
      url: '/api/v1/snapshot',
      headers: browserHeaders
    })
    expect(snapshot.statusCode).toBe(200)
    expect(dataOf(snapshot.json())).toMatchObject({
      access_contract: { provider: 'core' }
    })
    await fixture.close()
  })

  it('uses revision-bound cursors and rejects tampering or collection changes', async () => {
    const fixture = await createFixture()
    for (const title of ['First', 'Second', 'Third']) {
      const response = await fixture.app.inject({
        method: 'POST', url: '/api/v1/tasks', headers: browserHeaders, payload: { title }
      })
      expect(response.statusCode).toBe(201)
    }

    const first = await fixture.app.inject({ method: 'GET', url: '/api/v1/tasks?limit=2', headers: browserHeaders })
    const firstPage = dataOf(first.json())
    expect(first.statusCode).toBe(200)
    expect(arrayField(firstPage, 'items')).toHaveLength(2)
    const cursor = stringField(firstPage, 'next_cursor')

    const second = await fixture.app.inject({
      method: 'GET', url: `/api/v1/tasks?limit=2&cursor=${encodeURIComponent(cursor)}`, headers: browserHeaders
    })
    expect(second.statusCode).toBe(200)
    expect(arrayField(dataOf(second.json()), 'items')).toHaveLength(1)

    const tampered = `${cursor.slice(0, -1)}${cursor.endsWith('A') ? 'B' : 'A'}`
    const invalid = await fixture.app.inject({
      method: 'GET', url: `/api/v1/tasks?limit=2&cursor=${encodeURIComponent(tampered)}`, headers: browserHeaders
    })
    expect(invalid.statusCode).toBe(400)
    expect(errorCode(invalid.json())).toBe('PAGE_CURSOR_INVALID')

    const pageBeforeChange = await fixture.app.inject({ method: 'GET', url: '/api/v1/tasks?limit=1', headers: browserHeaders })
    const staleCursor = stringField(dataOf(pageBeforeChange.json()), 'next_cursor')
    await fixture.app.inject({
      method: 'POST', url: '/api/v1/tasks', headers: browserHeaders, payload: { title: 'Fourth' }
    })
    const conflict = await fixture.app.inject({
      method: 'GET', url: `/api/v1/tasks?limit=1&cursor=${encodeURIComponent(staleCursor)}`, headers: browserHeaders
    })
    expect(conflict.statusCode).toBe(409)
    expect(errorCode(conflict.json())).toBe('PAGE_REVISION_CONFLICT')
    await fixture.close()
  })

  it('serves Task, Agent, Context, Direct Call, Result, Snapshot, and Artifact workflows', async () => {
    const fixture = await createFixture(true)
    const task = dataOf((await fixture.app.inject({
      method: 'POST', url: '/api/v1/tasks', headers: browserHeaders, payload: { title: 'HTTP workflow' }
    })).json())
    const taskId = stringField(task, 'task_id')
    const agentResponse = await fixture.app.inject({
      method: 'POST', url: `/api/v1/tasks/${taskId}/agents`, headers: browserHeaders,
      payload: { name: 'Primary', initial_prompt: 'Keep this context.' }
    })
    expect(agentResponse.statusCode).toBe(201)
    const agent = dataOf(agentResponse.json())
    const agentId = stringField(agent, 'agent_id')

    const context = dataOf((await fixture.app.inject({
      method: 'GET', url: `/api/v1/agents/${agentId}/context?direction=forward`, headers: browserHeaders
    })).json())
    const contextItem = recordOf(arrayField(context, 'items')[0])
    const groupId = stringField(contextItem, 'turn_group_id')
    const targets = dataOf((await fixture.app.inject({
      method: 'GET',
      url: `/api/v1/agents/${agentId}/context/override-targets?turn_group_id=${groupId}`,
      headers: browserHeaders
    })).json())
    const groupTarget = arrayField(targets, 'items').map(recordOf)
      .find((target) => target.target_kind === 'turn_group')
    expect(groupTarget).toBeDefined()
    const override = await fixture.app.inject({
      method: 'POST', url: '/api/v1/context-overrides', headers: browserHeaders,
      payload: {
        agent_id: agentId,
        turn_group_id: groupId,
        target_kind: 'turn_group',
        target_key: groupId,
        mode: 'replace',
        body_text: 'Replacement context.',
        source_digest: stringField(groupTarget ?? {}, 'source_digest'),
        expected_context_revision: numberField(context, 'collection_revision')
      }
    })
    expect(override.statusCode).toBe(201)
    const preview = dataOf((await fixture.app.inject({
      method: 'POST', url: `/api/v1/agents/${agentId}/context/preview`, headers: browserHeaders,
      payload: { expected_context_revision: numberField(dataOf((await fixture.app.inject({
        method: 'GET', url: `/api/v1/agents/${agentId}/context?direction=forward`, headers: browserHeaders
      })).json()), 'collection_revision') }
    })).json())
    expect(JSON.stringify(preview)).toContain('Replacement context.')
    expect(preview.target_model_reference).toBe(fixture.config.current.roles.agent.model)
    expect(recordOf(preview.profile)).toMatchObject({ id: 'generic', version: 1 })
    expect(String(recordOf(preview.profile).digest)).toMatch(/^sha256:/)
    expect(recordOf(preview.context_source)).toMatchObject({ id: 'core.context-source', version: '1' })
    expect(String(recordOf(preview.context_source).input_digest)).toMatch(/^sha256:/)
    expect(String(recordOf(preview.context_source).output_digest)).toMatch(/^sha256:/)
    expect(arrayField(preview, 'context_source_map')).toHaveLength(1)
    expect(recordOf(preview.budget_plan)).toMatchObject({
      budget_verified: false,
      decision: 'proceed'
    })

    const direct = await fixture.app.inject({
      method: 'POST', url: '/api/v1/calls',
      headers: { ...browserHeaders, 'idempotency-key': 'http-echo-1' },
      payload: { capability_id: 'system_echo', arguments: { text: 'hello over HTTP' } }
    })
    expect(direct.statusCode).toBe(202)
    const directSummary = dataOf(direct.json())
    expect(directSummary).not.toHaveProperty('concurrency')
    const directId = stringField(directSummary, 'call_id')
    const completed = await waitFor(async () => {
      const response = await fixture.app.inject({ method: 'GET', url: `/api/v1/calls/${directId}`, headers: browserHeaders })
      const detail = dataOf(response.json())
      return recordOf(detail.summary).state === 'COMPLETED' ? detail : null
    })
    expect(completed).toMatchObject({ agent_id: null })
    expect(completed).toHaveProperty('concurrency')
    expect(recordOf(completed.summary)).not.toHaveProperty('concurrency')
    const resultId = stringField(completed, 'result_id')
    const result = dataOf((await fixture.app.inject({
      method: 'GET', url: `/api/v1/results/${resultId}`, headers: browserHeaders
    })).json())
    expect(result).toMatchObject({ outcome: 'success', text: 'hello over HTTP' })

    const artifactCall = await fixture.app.inject({
      method: 'POST', url: '/api/v1/calls',
      headers: { ...browserHeaders, 'idempotency-key': 'http-artifact-1' },
      payload: { capability_id: 'artifact_test', arguments: {} }
    })
    const artifactCallId = stringField(dataOf(artifactCall.json()), 'call_id')
    const artifactCompleted = await waitFor(async () => {
      const response = await fixture.app.inject({
        method: 'GET', url: `/api/v1/calls/${artifactCallId}`, headers: browserHeaders
      })
      const detail = dataOf(response.json())
      return recordOf(detail.summary).state === 'COMPLETED' ? detail : null
    })
    const artifactResult = dataOf((await fixture.app.inject({
      method: 'GET', url: `/api/v1/results/${stringField(artifactCompleted, 'result_id')}`, headers: browserHeaders
    })).json())
    const artifactId = String(arrayField(artifactResult, 'artifact_ids')[0])
    const full = await fixture.app.inject({
      method: 'GET', url: `/api/v1/artifacts/${artifactId}`, headers: browserHeaders
    })
    expect(full.statusCode).toBe(200)
    expect(full.body).toBe('artifact body')
    const partial = await fixture.app.inject({
      method: 'GET', url: `/api/v1/artifacts/${artifactId}`,
      headers: { ...browserHeaders, range: 'bytes=0-7' }
    })
    expect(partial.statusCode).toBe(206)
    expect(partial.body).toBe('artifact')
    const invalidRange = await fixture.app.inject({
      method: 'GET', url: `/api/v1/artifacts/${artifactId}`,
      headers: { ...browserHeaders, range: 'bytes=100-200' }
    })
    expect(invalidRange.statusCode).toBe(416)

    const snapshot = dataOf((await fixture.app.inject({
      method: 'GET', url: '/api/v1/snapshot', headers: browserHeaders
    })).json())
    expect(arrayField(snapshot, 'tasks')).toHaveLength(1)
    expect(snapshot).toMatchObject({ metadata_revision: fixture.events.metadataRevision })
    await fixture.close()
  })

  it('aborts an executing Run Worker after commit and retains its Lease until process exit', async () => {
    const fixture = await createFixture()
    const task = await fixture.store.createTask('Worker cancellation')
    const agent = await fixture.store.createAgent({
      taskId: String(task.task_id), name: 'Agent',
      defaults: {
        model: fixture.config.current.roles.agent.model,
        modelReasoningEffort: fixture.config.current.roles.agent.modelReasoningEffort,
        policyPreset: fixture.config.current.roles.agent.policyPreset ?? 'Read'
      },
      definitions: fixture.registry.allSnapshots()
    })
    const agentId = String(agent.agent_id)
    await fixture.store.loadCapabilitiesFromSearch(agentId, ['command_run'], ['command_run'])
    const enqueued = await fixture.store.enqueueMessage({
      agentId, clientId: 'sha256:client', idempotencyKey: 'worker-cancel-run',
      requestDigest: 'sha256:worker-cancel-run', text: 'run until cancelled'
    })
    const step = await fixture.store.beginStep(String(enqueued.run_id))
    const attempt = await fixture.store.prepareAgentAttempt({
      stepId: String(step.step_id), model: fixture.config.current.roles.agent.model,
      modelReasoningEffort: fixture.config.current.roles.agent.modelReasoningEffort,
      reason: 'initial', inputDigest: 'sha256:worker-cancel-input',
      projectionDigest: 'sha256:worker-cancel-projection', configDigest: fixture.config.activeDigest
    })
    await fixture.store.startModelAttempt(String(attempt.attempt_id), Number(attempt.revision))
    const definition = fixture.registry.resolve('command_run')
    const longRunning = await fixture.store.createStreamCall({
      attemptId: String(attempt.attempt_id), providerCallId: 'provider-worker-cancel', toolOrdinal: 1,
      requestedCapability: 'command_run', capabilityId: 'command_run',
      definitionDigest: definition.definitionDigest,
      arguments: { command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'] },
      policyValue: 'read_only', effectScope: 'full',
      concurrency: { safe: false, claims: [{ key: 'global:unclassified', access: 'exclusive' }], reason: 'test process' },
      initialState: 'QUEUED', errorCode: null
    })
    await fixture.store.closeModelStream({
      attemptId: String(attempt.attempt_id), text: '', thinking: '',
      toolParts: [{ part_id: 'part:worker-cancel', type: 'tool_use', call_id: longRunning.call_id }]
    })
    await fixture.directCalls.kick(String(longRunning.call_id))
    await waitFor(() => {
      const detail = fixture.store.callDetail(String(longRunning.call_id))
      return recordOf(detail.summary).state === 'EXECUTING' ? true : null
    })
    const queued = await fixture.directCalls.create({
      clientId: 'sha256:client', idempotencyKey: 'worker-after-cancel', capabilityId: 'command_run',
      arguments: { command: process.execPath, args: ['-e', 'process.stdout.write("continued")'] }
    })
    await new Promise((resolveWait) => setTimeout(resolveWait, 20))
    expect(recordOf(fixture.store.callDetail(String(queued.call_id)).summary).state).toBe('QUEUED')
    const run = fixture.store.runsPage(agentId).items[0] as Readonly<Record<string, unknown>>

    const cancelled = await fixture.app.inject({
      method: 'POST', url: `/api/v1/agents/${agentId}/cancel`, headers: browserHeaders,
      payload: { run_id: enqueued.run_id, expected_revision: run.revision }
    })

    expect(cancelled.statusCode).toBe(200)
    expect(dataOf(cancelled.json())).toMatchObject({ status: 'CANCELLED' })
    expect(recordOf(fixture.store.callDetail(String(longRunning.call_id)).summary)).toMatchObject({
      state: 'COMPLETED', outcome: 'cancelled', outcome_unknown: true
    })
    const continued = await waitFor(() => {
      const detail = fixture.store.callDetail(String(queued.call_id))
      return recordOf(detail.summary).state === 'COMPLETED' ? detail : null
    })
    const continuedResult = fixture.store.resultDocument(String(continued.result_id))
    expect(continuedResult).toMatchObject({ outcome: 'success', text: 'continued' })
    await fixture.close()
  })

  it('sends subscription.ready before Snapshot and closes SSE after pair revocation', async () => {
    const fixture = await createFixture()
    const address = await fixture.app.listen({ host: '127.0.0.1', port: 0 })
    const response = await fetch(`${address}/api/v1/events`, { headers: browserHeaders })
    expect(response.status).toBe(200)
    const reader = response.body?.getReader()
    if (reader === undefined) throw new TypeError('Expected an SSE response body.')
    const ready = await readSseEvent(reader)
    expect(ready).toMatchObject({
      kind: 'runtime.notice',
      code: 'subscription.ready',
      metadata_revision: fixture.events.metadataRevision
    })
    const snapshotResponse = await fetch(`${address}/api/v1/snapshot`, { headers: browserHeaders })
    const snapshot = dataOf(await snapshotResponse.json())
    expect(snapshot).toMatchObject({
      metadata_revision: ready.metadata_revision,
      config_digest: ready.config_digest,
      pair_digest: ready.pair_digest,
      runtime_contract_digest: ready.runtime_contract_digest
    })

    const pairDocument = JSON.parse(await readFile(fixture.pairPath, 'utf8')) as {
      clients: Array<Record<string, unknown>>
    }
    const verified = pairDocument.clients[0]
    if (verified === undefined) throw new TypeError('Expected a paired client.')
    verified.isVerified = false
    await writeFile(fixture.pairPath, `${JSON.stringify(pairDocument, null, 2)}\n`, 'utf8')
    await fixture.pair.reload()
    const closed = await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('SSE did not close.')), 1000))
    ])
    expect(closed.done).toBe(true)
    await fixture.close()
  })
})

async function createFixture(withArtifactCapability = false): Promise<{
  readonly app: FastifyInstance
  readonly config: ConfigRuntime
  readonly pairPath: string
  readonly pair: PairStore
  readonly events: EventBus
  readonly store: LensStore
  readonly registry: CapabilityRegistry
  readonly directCalls: DirectCallRuntime
  readonly agentRuntime: AgentRuntime
  readonly logs: StructuredLogRecorder
  readonly readiness: ReturnType<typeof createReadinessState>
  close(): Promise<void>
}> {
  const root = await mkdtemp(join(tmpdir(), 'lens-http-'))
  temporary.push(root)
  await mkdir(join(root, 'config'), { recursive: true })
  const configPath = join(root, 'config', 'lens.jsonc')
  const pairPath = join(root, 'config', 'pair.json')
  await writeFile(configPath, await readFile(resolve('config/lens.jsonc'), 'utf8'), 'utf8')
  const identity = identifyClient(browserHeaders)
  if (identity.clientKind !== 'browser') throw new TypeError('Expected a browser identity.')
  const timestamp = new Date().toISOString()
  await writeFile(pairPath, `${JSON.stringify({ clients: [{
    client_id: identity.clientId,
    client_kind: 'browser',
    mac: null,
    hardware_id: null,
    browser_fingerprint: identity.browserFingerprint,
    isVerified: true,
    label: 'test',
    first_seen_at: timestamp,
    last_seen_at: timestamp
  }] }, null, 2)}\n`, 'utf8')

  const config = new ConfigRuntime(configPath)
  await config.loadInitial()
  const pair = new PairStore(pairPath)
  await pair.loadInitial()
  const events = new EventBus({
    configDigest: config.activeDigest,
    pairDigest: pair.pairDigest,
    runtimeContractDigest: 'sha256:test'
  }, config.current.sse)
  const logs = new StructuredLogRecorder()
  const store = new LensStore(openDatabase(resolve('.'), resolve(root, config.current.database.path)), events, undefined, logs)
  const registry = new CapabilityRegistry()
  registerCoreCapabilities(registry, { store, workspaceRoot: root })
  if (withArtifactCapability) {
    const artifactDefinition = {
      id: 'artifact_test', version: '1', name: 'Artifact test', kind: 'function',
      shortDescription: 'Create an artifact.', searchHints: [], loadMode: 'eager',
      modelSurfaces: ['callable_schema'], inputSchema: Type.Object({}),
      adapterId: 'test.artifact', staticEffectScope: 'read_only',
      defaultAssignment: 'none', timeoutMs: 1000, outputLimitBytes: 1000
    } as const
    registry.register(artifactDefinition, {
      execute() {
        return Promise.resolve({
          text: 'created',
          artifacts: [{ name: 'report.txt', mediaType: 'text/plain', bytes: Buffer.from('artifact body') }]
        })
      }
    }, createCapabilityAdapterManifest(artifactDefinition))
  }
  await events.updateMetadata({
    configDigest: config.activeDigest,
    pairDigest: pair.pairDigest,
    runtimeContractDigest: registry.digest
  })
  const directCalls = new DirectCallRuntime(
    store,
    registry,
    root,
    config.current.concurrency,
    resolve(root, 'artifacts'),
    undefined,
    undefined,
    logs
  )
  const agentRuntime = new AgentRuntime(store, config, registry, directCalls, events, root, undefined, undefined, undefined, logs)
  directCalls.setAgentReadyHandler((agentId) => agentRuntime.kick(agentId))
  const unsubscribePair = pair.subscribe((change) => {
    void events.updateMetadata({
      configDigest: config.activeDigest,
      pairDigest: change.pairDigest,
      runtimeContractDigest: registry.digest
    })
    for (const clientId of change.revokedClientIds) events.closeClient(clientId)
  })
  const readiness = createReadinessState()
  readiness.mode = 'full'
  const app = createServer({
    workspaceRoot: root,
    config,
    pair,
    store,
    registry,
    events,
    directCalls,
    agentRuntime,
    readiness,
    logs
  })
  let closed = false
  return {
    app,
    readiness,
    config,
    pairPath,
    pair,
    events,
    store,
    registry,
    directCalls,
    agentRuntime,
    logs,
    close: async () => {
      if (closed) return
      closed = true
      unsubscribePair()
      await app.close()
      await Promise.all([agentRuntime.shutdown(), directCalls.shutdown()])
      store.close()
    }
  }
}

async function readSseEvent(
  reader: ReadableStreamDefaultReader<Uint8Array>
): Promise<Readonly<Record<string, unknown>>> {
  const decoder = new TextDecoder()
  let buffered = ''
  for (;;) {
    const next = await reader.read()
    if (next.done) throw new Error('SSE closed before an event arrived.')
    buffered += decoder.decode(next.value, { stream: true })
    const boundary = buffered.indexOf('\n\n')
    if (boundary < 0) continue
    const data = buffered.slice(0, boundary).split('\n')
      .find((line) => line.startsWith('data: '))
    if (data === undefined) throw new Error('SSE event has no data field.')
    return recordOf(JSON.parse(data.slice(6)))
  }
}

function dataOf(value: unknown): Readonly<Record<string, unknown>> {
  return recordOf(recordOf(value).data)
}

function errorCode(value: unknown): unknown {
  return recordOf(recordOf(value).error).code
}

function recordOf(value: unknown): Readonly<Record<string, unknown>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new TypeError('Expected an object.')
  return value as Readonly<Record<string, unknown>>
}

function arrayField(value: Readonly<Record<string, unknown>>, key: string): readonly unknown[] {
  const field = value[key]
  if (!Array.isArray(field)) throw new TypeError(`Expected ${key} to be an array.`)
  return field
}

function stringField(value: Readonly<Record<string, unknown>>, key: string): string {
  const field = value[key]
  if (typeof field !== 'string') throw new TypeError(`Expected ${key} to be a string.`)
  return field
}

function numberField(value: Readonly<Record<string, unknown>>, key: string): number {
  const field = value[key]
  const number = typeof field === 'number' ? field : Number(field)
  if (!Number.isSafeInteger(number)) throw new TypeError(`Expected ${key} to be an integer.`)
  return number
}

async function waitFor<T>(read: () => T | null | Promise<T | null>): Promise<T> {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    const value = await read()
    if (value !== null) return value
    await new Promise((resolveWait) => setTimeout(resolveWait, 5))
  }
  throw new Error('Timed out waiting for state transition.')
}
