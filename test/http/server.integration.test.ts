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

  it('exposes CORE detail, batch, timeline, and diagnostics reads with their wire boundaries', async () => {
    const fixture = await createFixture()
    const task = dataOf((await fixture.app.inject({
      method: 'POST', url: '/api/v1/tasks', headers: browserHeaders, payload: { title: 'CORE reads' }
    })).json())
    const taskId = stringField(task, 'task_id')
    const agent = dataOf((await fixture.app.inject({
      method: 'POST', url: `/api/v1/tasks/${taskId}/agents`, headers: browserHeaders,
      payload: { name: 'Primary', initial_prompt: 'Goal context' }
    })).json())
    const agentId = stringField(agent, 'agent_id')
    const message = await fixture.app.inject({
      method: 'POST', url: `/api/v1/agents/${agentId}/messages`,
      headers: { ...browserHeaders, 'idempotency-key': 'core-reads-message' },
      payload: { text: 'Start CORE read workflow.' }
    })
    expect(message.statusCode).toBe(202)
    const context = dataOf((await fixture.app.inject({
      method: 'GET', url: `/api/v1/agents/${agentId}/context?direction=forward`, headers: browserHeaders
    })).json())
    const contextItem = recordOf(arrayField(context, 'items')[0])
    const contextItemId = stringField(contextItem, 'context_item_id')
    const messageId = stringField(contextItem, 'source_id')

    const detail = await fixture.app.inject({
      method: 'GET', url: `/api/v1/context/${contextItemId}`, headers: browserHeaders
    })
    expect(detail.statusCode).toBe(200)
    expect(dataOf(detail.json())).toMatchObject({
      context_item_id: contextItemId, source_route: `/api/v1/messages/${messageId}`,
      source_kind: 'message', locked: false
    })

    const batch = await fixture.app.inject({
      method: 'POST', url: '/api/v1/messages/batch', headers: browserHeaders,
      payload: { message_ids: [messageId, 'message:missing'] }
    })
    expect(batch.statusCode).toBe(200)
    expect(dataOf(batch.json())).toMatchObject({
      items: [expect.objectContaining({ message_id: messageId })], missing_ids: ['message:missing']
    })
    const duplicateBatch = await fixture.app.inject({
      method: 'POST', url: '/api/v1/messages/batch', headers: browserHeaders,
      payload: { message_ids: [messageId, messageId] }
    })
    expect(duplicateBatch.statusCode).toBe(400)
    expect(errorCode(duplicateBatch.json())).toBe('SCHEMA_INVALID')

    const runs = dataOf((await fixture.app.inject({
      method: 'GET', url: `/api/v1/agents/${agentId}/runs`, headers: browserHeaders
    })).json())
    const runId = stringField(recordOf(arrayField(runs, 'items')[0]), 'run_id')
    const runDetail = await fixture.app.inject({
      method: 'GET', url: `/api/v1/runs/${runId}`, headers: browserHeaders
    })
    expect(runDetail.statusCode).toBe(200)
    expect(dataOf(runDetail.json())).toMatchObject({ run: { run_id: runId }, agent_id: agentId })

    const timelineWithoutCalls = await fixture.app.inject({
      method: 'GET', url: `/api/v1/runs/${runId}/timeline?include_calls=false&step_limit=1`, headers: browserHeaders
    })
    expect(timelineWithoutCalls.statusCode).toBe(200)
    expect(dataOf(timelineWithoutCalls.json())).toMatchObject({ calls: null })

    const options = await fixture.app.inject({
      method: 'GET', url: '/api/v1/config/options', headers: browserHeaders
    })
    expect(options.statusCode).toBe(200)
    const optionData = dataOf(options.json())
    expect(optionData).toHaveProperty('models')
    expect(optionData).toHaveProperty('roles')
    expect(optionData).not.toHaveProperty('providers')
    expect(JSON.stringify(optionData)).not.toContain('apiKey')
    expect(JSON.stringify(optionData)).not.toContain('OPENAI_API_KEY')

    const diagnostics = await fixture.app.inject({
      method: 'GET', url: '/api/v1/runtime/diagnostics', headers: browserHeaders
    })
    expect(diagnostics.statusCode).toBe(200)
    const diagnosticData = dataOf(diagnostics.json())
    expect(diagnosticData).toHaveProperty('access_contract')
    expect(diagnosticData).not.toHaveProperty('pair_file')
    expect(diagnosticData).not.toHaveProperty('database_path')
    expect(JSON.stringify(diagnosticData)).not.toContain(fixture.pairPath)

    const storage = await fixture.app.inject({
      method: 'GET', url: '/api/v1/runtime/storage', headers: browserHeaders
    })
    expect(storage.statusCode).toBe(200)
    const storageData = dataOf(storage.json())
    expect(storageData).toHaveProperty('database.size_bytes')
    expect(storageData).not.toHaveProperty('database.path')
    expect(storageData).not.toHaveProperty('artifacts.root')
    await fixture.close()
  })

  it('keeps every CORE batch read ordered, partial, and bound to one state revision', async () => {
    const fixture = await createFixture()
    const task = dataOf((await fixture.app.inject({
      method: 'POST', url: '/api/v1/tasks', headers: browserHeaders, payload: { title: 'CORE batches' }
    })).json())
    const agent = dataOf((await fixture.app.inject({
      method: 'POST', url: `/api/v1/tasks/${stringField(task, 'task_id')}/agents`, headers: browserHeaders,
      payload: { name: 'Batch Agent', initial_prompt: 'first message' }
    })).json())
    const agentId = stringField(agent, 'agent_id')
    const queued = await fixture.store.enqueueMessage({
      agentId, clientId: 'sha256:batch-client', idempotencyKey: 'batch-message',
      requestDigest: 'sha256:batch-message', text: 'second message'
    })
    await fixture.store.beginStep(String(queued.run_id))
    const context = fixture.store.contextPage(agentId, 'forward').items
    const contextIds = context.map((item) => stringField(recordOf(item), 'context_item_id'))
    const messageIds = context.map((item) => stringField(recordOf(item), 'source_id'))
    expect(contextIds).toHaveLength(2)

    const completedCalls = []
    for (const ordinal of [1, 2]) {
      const response = await fixture.app.inject({
        method: 'POST', url: '/api/v1/calls',
        headers: { ...browserHeaders, 'idempotency-key': `batch-call-${ordinal}` },
        payload: { capability_id: 'system_echo', arguments: { text: `batch ${ordinal}` } }
      })
      const callId = stringField(dataOf(response.json()), 'call_id')
      completedCalls.push(await waitFor(async () => {
        const detail = dataOf((await fixture.app.inject({
          method: 'GET', url: `/api/v1/calls/${callId}`, headers: browserHeaders
        })).json())
        return recordOf(detail.summary).state === 'COMPLETED' ? detail : null
      }))
    }

    const cases = [
      {
        path: 'context-items', field: 'context_item_ids', ids: contextIds,
        itemId: 'context_item_id', missing: 'context:missing'
      },
      {
        path: 'messages', field: 'message_ids', ids: messageIds,
        itemId: 'message_id', missing: 'message:missing'
      },
      {
        path: 'results', field: 'result_ids',
        ids: completedCalls.map((call) => stringField(call, 'result_id')),
        itemId: 'result_id', missing: 'result:missing'
      },
      {
        path: 'calls', field: 'call_ids',
        ids: completedCalls.map((call) => stringField(recordOf(call.summary), 'call_id')),
        itemId: 'summary.call_id', missing: 'call:missing'
      }
    ] as const
    for (const item of cases) {
      const expected = [item.ids[1], item.ids[0]] as const
      const response = await fixture.app.inject({
        method: 'POST', url: `/api/v1/${item.path}/batch`, headers: browserHeaders,
        payload: { [item.field]: [...expected, item.missing] }
      })
      expect(response.statusCode).toBe(200)
      const batch = dataOf(response.json())
      const returnedIds = arrayField(batch, 'items').map((value) => {
        const record = recordOf(value)
        return item.itemId === 'summary.call_id'
          ? stringField(recordOf(record.summary), 'call_id')
          : stringField(record, item.itemId)
      })
      expect(returnedIds).toEqual(expected)
      expect(batch.missing_ids).toEqual([item.missing])
      expect(batch.state_revision).toBe(fixture.store.stateRevision)
    }
    await fixture.close()
  })

  it('enforces CORE subagent replay, target validation, and server-computed broadcast targets', async () => {
    const fixture = await createFixture()
    const task = dataOf((await fixture.app.inject({
      method: 'POST', url: '/api/v1/tasks', headers: browserHeaders, payload: { title: 'CORE subagents' }
    })).json())
    const taskId = stringField(task, 'task_id')
    const parent = dataOf((await fixture.app.inject({
      method: 'POST', url: `/api/v1/tasks/${taskId}/agents`, headers: browserHeaders,
      payload: { name: 'Parent' }
    })).json())
    const parentId = stringField(parent, 'agent_id')
    const createHeaders = { ...browserHeaders, 'idempotency-key': 'core-subagent-1' }
    const createPayload = { name: 'Child', fork_context: 'none', initial_message: 'hello child' }
    const first = await fixture.app.inject({
      method: 'POST', url: `/api/v1/agents/${parentId}/subagents`, headers: createHeaders, payload: createPayload
    })
    expect(first.statusCode).toBe(201)
    const firstData = dataOf(first.json())
    const childId = stringField(recordOf(firstData.agent), 'agent_id')
    const replay = await fixture.app.inject({
      method: 'POST', url: `/api/v1/agents/${parentId}/subagents`, headers: createHeaders, payload: createPayload
    })
    expect(replay.statusCode).toBe(201)
    expect(dataOf(replay.json())).toEqual(firstData)

    const conflict = await fixture.app.inject({
      method: 'POST', url: `/api/v1/agents/${parentId}/subagents`, headers: createHeaders,
      payload: { ...createPayload, name: 'Changed' }
    })
    expect(conflict.statusCode).toBe(409)
    expect(errorCode(conflict.json())).toBe('MESSAGE_REQUEST_KEY_CONFLICT')

    const invalidTarget = await fixture.app.inject({
      method: 'POST', url: `/api/v1/agents/${parentId}/subagent-messages`,
      headers: { ...browserHeaders, 'idempotency-key': 'core-message-invalid' },
      payload: { target_agent_id: parentId, message: 'invalid target' }
    })
    expect(invalidTarget.statusCode).toBe(422)
    expect(errorCode(invalidTarget.json())).toBe('SUBAGENT_TARGET_INVALID')

    const messageHeaders = { ...browserHeaders, 'idempotency-key': 'core-message-1' }
    const messagePayload = { target_agent_id: childId, message: 'one delivery' }
    const message = await fixture.app.inject({
      method: 'POST', url: `/api/v1/agents/${parentId}/subagent-messages`, headers: messageHeaders,
      payload: messagePayload
    })
    expect(message.statusCode).toBe(202)
    const messageReplay = await fixture.app.inject({
      method: 'POST', url: `/api/v1/agents/${parentId}/subagent-messages`, headers: messageHeaders,
      payload: messagePayload
    })
    expect(dataOf(messageReplay.json())).toEqual(dataOf(message.json()))

    const broadcast = await fixture.app.inject({
      method: 'POST', url: `/api/v1/agents/${parentId}/subagent-broadcasts`,
      headers: { ...browserHeaders, 'idempotency-key': 'core-broadcast-1' }, payload: { message: 'broadcast' }
    })
    expect(broadcast.statusCode).toBe(202)
    expect(dataOf(broadcast.json())).toMatchObject({ delivered: 1, targets: [
      expect.objectContaining({ agent_id: childId })
    ] })
    await fixture.close()
  })

  it('binds CORE pagination to collection revisions and preserves output source distinctions', async () => {
    const fixture = await createFixture()
    const task = await fixture.store.createTask('CORE pagination')
    const agent = await fixture.store.createAgent({
      taskId: String(task.task_id), name: 'Agent', initialPrompt: 'system context',
      defaults: {
        model: fixture.config.current.roles.agent.model,
        modelReasoningEffort: fixture.config.current.roles.agent.modelReasoningEffort,
        policyPreset: fixture.config.current.roles.agent.policyPreset ?? 'Read'
      }, definitions: fixture.registry.allSnapshots()
    })
    const agentId = String(agent.agent_id)
    const queued = await fixture.store.enqueueMessage({
      agentId, clientId: 'sha256:core-pagination-client', idempotencyKey: 'core-pagination-message',
      requestDigest: 'sha256:core-pagination-message', text: 'run'
    })
    const step = await fixture.store.beginStep(String(queued.run_id))
    const attempt = await fixture.store.prepareAgentAttempt({
      stepId: String(step.step_id), model: fixture.config.current.roles.agent.model,
      modelReasoningEffort: fixture.config.current.roles.agent.modelReasoningEffort,
      reason: 'initial', inputDigest: 'sha256:core-pagination-input',
      projectionDigest: 'sha256:core-pagination-projection', configDigest: fixture.config.activeDigest
    })
    await fixture.store.startModelAttempt(String(attempt.attempt_id), Number(attempt.revision))
    await fixture.store.persistPartialModelOutput(String(attempt.attempt_id), 'partial', 'thinking')

    const output = await fixture.app.inject({
      method: 'GET', url: `/api/v1/steps/${String(step.step_id)}/output`, headers: browserHeaders
    })
    expect(output.statusCode).toBe(200)
    expect(dataOf(output.json())).toMatchObject({
      text: 'partial', thinking: 'thinking', incomplete: true, source: 'partial_attempt',
      assistant_message_id: null
    })
    const groups = await fixture.app.inject({
      method: 'GET', url: `/api/v1/agents/${agentId}/context/turn-groups?limit=1&direction=forward`, headers: browserHeaders
    })
    expect(groups.statusCode).toBe(200)
    const groupPage = dataOf(groups.json())
    expect(arrayField(groupPage, 'items')).toHaveLength(1)
    const cursor = groupPage.next_cursor
    if (typeof cursor !== 'string') throw new Error('Expected a second TurnGroup page.')
    const secondGroups = await fixture.app.inject({
      method: 'GET',
      url: `/api/v1/agents/${agentId}/context/turn-groups?limit=1&direction=forward&cursor=${encodeURIComponent(cursor)}`,
      headers: browserHeaders
    })
    expect(secondGroups.statusCode).toBe(200)
    expect(arrayField(dataOf(secondGroups.json()), 'items')).toHaveLength(1)
    await fixture.store.setContextVisibility(
      agentId,
      [stringField(recordOf(arrayField(groupPage, 'items')[0]), 'turn_group_id')],
      false,
      Number(groupPage.collection_revision)
    )
    const staleGroups = await fixture.app.inject({
      method: 'GET',
      url: `/api/v1/agents/${agentId}/context/turn-groups?limit=1&direction=forward&cursor=${encodeURIComponent(cursor)}`,
      headers: browserHeaders
    })
    expect(staleGroups.statusCode).toBe(409)
    expect(errorCode(staleGroups.json())).toBe('PAGE_REVISION_CONFLICT')

    const contextBeforeProjection = fixture.store.contextPage(agentId, 'forward')
    const stateBeforeProjection = fixture.store.stateRevision
    const anchor = stringField(recordOf(contextBeforeProjection.items[0]), 'context_item_id')
    const decision = (key: string) => ({
      anchor_context_item_id: anchor,
      stage: 'snip' as const,
      decision_key: key,
      source_set_digest: `sha256:${key.padEnd(64, '0')}`,
      override_set_digest: `sha256:${'override'.padEnd(64, '0')}`,
      tokenizer_id: 'test-tokenizer',
      stage_version: 'projection-v1',
      config_digest: fixture.config.activeDigest,
      decision_json: { key }
    })
    await fixture.store.cacheProjectionDecisions(agentId, [decision('one'), decision('two')])
    expect(fixture.store.stateRevision).toBe(stateBeforeProjection)
    expect(fixture.store.contextPage(agentId, 'forward').collection_revision)
      .toBe(contextBeforeProjection.collection_revision)
    const projections = await fixture.app.inject({
      method: 'GET',
      url: `/api/v1/agents/${agentId}/context/projection/decisions?limit=1`,
      headers: browserHeaders
    })
    expect(projections.statusCode).toBe(200)
    const projectionPage = dataOf(projections.json())
    const projectionCursor = projectionPage.next_cursor
    if (typeof projectionCursor !== 'string') throw new Error('Expected a second Projection Decision page.')
    const secondProjection = await fixture.app.inject({
      method: 'GET',
      url: `/api/v1/agents/${agentId}/context/projection/decisions?limit=1&cursor=${encodeURIComponent(projectionCursor)}`,
      headers: browserHeaders
    })
    expect(secondProjection.statusCode).toBe(200)
    await fixture.store.cacheProjectionDecisions(agentId, [decision('three')])
    const staleProjection = await fixture.app.inject({
      method: 'GET',
      url: `/api/v1/agents/${agentId}/context/projection/decisions?limit=1&cursor=${encodeURIComponent(projectionCursor)}`,
      headers: browserHeaders
    })
    expect(staleProjection.statusCode).toBe(409)
    expect(errorCode(staleProjection.json())).toBe('PAGE_REVISION_CONFLICT')
    const badStep = await fixture.app.inject({
      method: 'GET', url: '/api/v1/steps/step:missing/output', headers: browserHeaders
    })
    expect(badStep.statusCode).toBe(404)
    expect(errorCode(badStep.json())).toBe('STEP_NOT_FOUND')
    await fixture.close()
  })

  it('maps CORE validation failures to stable schema and idempotency errors', async () => {
    const fixture = await createFixture()
    const invalidId = await fixture.app.inject({
      method: 'GET', url: '/api/v1/runs/invalid%20id', headers: browserHeaders
    })
    expect(invalidId.statusCode).toBe(400)
    expect(errorCode(invalidId.json())).toBe('SCHEMA_INVALID')

    const subagentRoutes = [
      '/api/v1/agents/agent:missing/subagents',
      '/api/v1/agents/agent:missing/subagent-messages',
      '/api/v1/agents/agent:missing/subagent-broadcasts'
    ] as const
    const bodies = [
      { name: 'Child', fork_context: 'none', initial_message: 'input' },
      { target_agent_id: 'agent:missing', message: 'input' },
      { message: 'input' }
    ] as const
    for (const [index, route] of subagentRoutes.entries()) {
      const body = bodies[index]
      if (body === undefined) throw new Error('Subagent validation fixture is incomplete.')
      const missing = await fixture.app.inject({ method: 'POST', url: route, headers: browserHeaders, payload: body })
      expect(missing.statusCode).toBe(400)
      expect(errorCode(missing.json())).toBe('IDEMPOTENCY_KEY_INVALID')
      const invalid = await fixture.app.inject({
        method: 'POST', url: route,
        headers: { ...browserHeaders, 'idempotency-key': 'contains whitespace' },
        payload: body
      })
      expect(invalid.statusCode).toBe(400)
      expect(errorCode(invalid.json())).toBe('IDEMPOTENCY_KEY_INVALID')
    }

    const batchCases = [
      ['context-items', 'context_item_ids'],
      ['messages', 'message_ids'],
      ['results', 'result_ids'],
      ['calls', 'call_ids']
    ] as const
    for (const [path, field] of batchCases) {
      const duplicate = await fixture.app.inject({
        method: 'POST', url: `/api/v1/${path}/batch`, headers: browserHeaders,
        payload: { [field]: ['entity:one', 'entity:one'] }
      })
      expect(duplicate.statusCode).toBe(400)
      expect(errorCode(duplicate.json())).toBe('SCHEMA_INVALID')
    }
    await fixture.close()
  })

  it('enforces Capability detail assignment boundaries and Subagent input requirements', async () => {
    const fixture = await createFixture()
    const task = dataOf((await fixture.app.inject({
      method: 'POST', url: '/api/v1/tasks', headers: browserHeaders, payload: { title: 'CORE boundaries' }
    })).json())
    const agent = dataOf((await fixture.app.inject({
      method: 'POST', url: `/api/v1/tasks/${stringField(task, 'task_id')}/agents`, headers: browserHeaders,
      payload: { name: 'Parent' }
    })).json())
    const agentId = stringField(agent, 'agent_id')

    const globalDetail = await fixture.app.inject({
      method: 'GET', url: '/api/v1/capabilities/command_run', headers: browserHeaders
    })
    expect(globalDetail.statusCode).toBe(200)
    expect(dataOf(globalDetail.json())).toMatchObject({ capability_id: 'command_run' })

    const unassigned = await fixture.app.inject({
      method: 'GET', url: `/api/v1/agents/${agentId}/capabilities/command_run`, headers: browserHeaders
    })
    expect(unassigned.statusCode).toBe(422)
    expect(errorCode(unassigned.json())).toBe('CAPABILITY_NOT_ASSIGNED')

    const unknown = await fixture.app.inject({
      method: 'GET', url: '/api/v1/capabilities/capability:missing', headers: browserHeaders
    })
    expect(unknown.statusCode).toBe(422)
    expect(errorCode(unknown.json())).toBe('CAPABILITY_UNAVAILABLE')

    const missingInput = await fixture.app.inject({
      method: 'POST', url: `/api/v1/agents/${agentId}/subagents`,
      headers: { ...browserHeaders, 'idempotency-key': 'core-subagent-input-required' },
      payload: { name: 'No input', fork_context: 'none' }
    })
    expect(missingInput.statusCode).toBe(422)
    expect(errorCode(missingInput.json())).toBe('SUBAGENT_INPUT_REQUIRED')

    const assigned = await fixture.app.inject({
      method: 'GET', url: `/api/v1/agents/${agentId}/capabilities/system_echo`, headers: browserHeaders
    })
    expect(assigned.statusCode).toBe(200)
    expect(dataOf(assigned.json())).toMatchObject({
      capability_id: 'system_echo', assignment: { agent_id: agentId }, loaded: { capability_id: 'system_echo' }
    })
    await fixture.close()
  })

  it('broadcasts to Root children and to a Subagent parent plus siblings', async () => {
    const fixture = await createFixture()
    const task = dataOf((await fixture.app.inject({
      method: 'POST', url: '/api/v1/tasks', headers: browserHeaders, payload: { title: 'CORE topology' }
    })).json())
    const root = dataOf((await fixture.app.inject({
      method: 'POST', url: `/api/v1/tasks/${stringField(task, 'task_id')}/agents`, headers: browserHeaders,
      payload: { name: 'Root' }
    })).json())
    const rootId = stringField(root, 'agent_id')
    const childHeaders = (key: string) => ({ ...browserHeaders, 'idempotency-key': key })
    const firstChild = dataOf((await fixture.app.inject({
      method: 'POST', url: `/api/v1/agents/${rootId}/subagents`, headers: childHeaders('topology-child-1'),
      payload: { name: 'Child 1', fork_context: 'none', initial_message: 'start 1' }
    })).json())
    const secondChild = dataOf((await fixture.app.inject({
      method: 'POST', url: `/api/v1/agents/${rootId}/subagents`, headers: childHeaders('topology-child-2'),
      payload: { name: 'Child 2', fork_context: 'none', initial_message: 'start 2' }
    })).json())
    const firstChildId = stringField(recordOf(firstChild.agent), 'agent_id')
    const secondChildId = stringField(recordOf(secondChild.agent), 'agent_id')

    const rootBroadcast = await fixture.app.inject({
      method: 'POST', url: `/api/v1/agents/${rootId}/subagent-broadcasts`,
      headers: childHeaders('topology-root-broadcast'), payload: { message: 'to both children' }
    })
    expect(rootBroadcast.statusCode).toBe(202)
    expect(dataOf(rootBroadcast.json())).toMatchObject({
      delivered: 2,
      targets: [
        expect.objectContaining({ agent_id: firstChildId }),
        expect.objectContaining({ agent_id: secondChildId })
      ]
    })

    const childBroadcast = await fixture.app.inject({
      method: 'POST', url: `/api/v1/agents/${firstChildId}/subagent-broadcasts`,
      headers: childHeaders('topology-child-broadcast'), payload: { message: 'to parent and sibling' }
    })
    expect(childBroadcast.statusCode).toBe(202)
    expect(dataOf(childBroadcast.json())).toMatchObject({
      delivered: 2,
      targets: [
        expect.objectContaining({ agent_id: rootId }),
        expect.objectContaining({ agent_id: secondChildId })
      ]
    })
    await fixture.close()
  })

  it('keeps Timeline step and call cursors independent and preserves Goal source digest', async () => {
    const fixture = await createFixture()
    const task = await fixture.store.createTask('CORE timeline')
    const agent = await fixture.store.createAgent({
      taskId: String(task.task_id), name: 'Agent',
      defaults: {
        model: fixture.config.current.roles.agent.model,
        modelReasoningEffort: fixture.config.current.roles.agent.modelReasoningEffort,
        policyPreset: fixture.config.current.roles.agent.policyPreset ?? 'Read'
      }, definitions: fixture.registry.allSnapshots()
    })
    const agentId = String(agent.agent_id)
    const longGoal = 'goal-' + 'x'.repeat(40_000)
    const queued = await fixture.store.enqueueMessage({
      agentId, clientId: 'sha256:core-timeline-client', idempotencyKey: 'core-timeline-message',
      requestDigest: 'sha256:core-timeline-message', text: longGoal
    })
    const step = await fixture.store.beginStep(String(queued.run_id))
    const runId = String(queued.run_id)
    const stepId = String(step.step_id)
    const goal = await fixture.app.inject({
      method: 'GET', url: `/api/v1/steps/${stepId}/goal`, headers: browserHeaders
    })
    expect(goal.statusCode).toBe(200)
    const goalData = dataOf(goal.json())
    expect(goalData.step_id).toBe(stepId)
    expect(goalData.truncated).toBe(true)
    expect(typeof goalData.source_byte_length).toBe('number')
    expect(String(goalData.source_digest)).toMatch(/^sha256:/)

    const definition = fixture.registry.resolve('system_echo')
    const createTimelineCall = async (activeStep: Readonly<Record<string, unknown>>, ordinal: number) => {
      const activeAttempt = await fixture.store.prepareAgentAttempt({
        stepId: String(activeStep.step_id), model: fixture.config.current.roles.agent.model,
        modelReasoningEffort: fixture.config.current.roles.agent.modelReasoningEffort,
        reason: 'initial', inputDigest: `sha256:timeline-input-${ordinal}`,
        projectionDigest: `sha256:timeline-projection-${ordinal}`, configDigest: fixture.config.activeDigest
      })
      await fixture.store.startModelAttempt(String(activeAttempt.attempt_id), Number(activeAttempt.revision))
      return fixture.store.createStreamCall({
        attemptId: String(activeAttempt.attempt_id), providerCallId: `timeline-call-${ordinal}`, toolOrdinal: 1,
        requestedCapability: 'system_echo', capabilityId: 'system_echo',
        definitionDigest: definition.definitionDigest, arguments: { text: String(ordinal) },
        policyValue: 'read_only', effectScope: 'read_only',
        concurrency: { safe: true, claims: [{ key: `timeline:${ordinal}`, access: 'read' }], reason: 'timeline test' },
        initialState: 'QUEUED', errorCode: null
      }).then(async (call) => {
        await fixture.store.closeModelStream({
          attemptId: String(activeAttempt.attempt_id), text: '', thinking: '',
          toolParts: [{ part_id: `timeline-part-${ordinal}`, type: 'tool_use', call_id: call.call_id }]
        })
        await fixture.store.startCall(String(call.call_id), Number(call.revision))
        await fixture.store.completeCall({
          callId: String(call.call_id), expectedRevision: Number(call.revision) + 1,
          outcome: 'success', text: `result ${ordinal}`, structured: null,
          truncated: false, errorCode: null
        })
        await fixture.store.yieldStepIfReady(String(activeStep.step_id))
        return call
      })
    }
    const firstCall = await createTimelineCall(step, 1)
    const secondStep = await fixture.store.beginStep(runId)
    const secondCall = await createTimelineCall(secondStep, 2)

    const cursorSource = await fixture.app.inject({
      method: 'POST', url: '/api/v1/tasks', headers: browserHeaders, payload: { title: 'Cursor source' }
    })
    const cursorSourceTwo = await fixture.app.inject({
      method: 'POST', url: '/api/v1/tasks', headers: browserHeaders, payload: { title: 'Cursor source two' }
    })
    expect(cursorSource.statusCode).toBe(201)
    expect(cursorSourceTwo.statusCode).toBe(201)
    const taskPage = await fixture.app.inject({
      method: 'GET', url: '/api/v1/tasks?limit=1', headers: browserHeaders
    })
    const taskCursor = dataOf(taskPage.json()).next_cursor
    if (typeof taskCursor !== 'string') throw new Error('Expected a valid cursor for timeline binding test.')

    const timeline = await fixture.app.inject({
      method: 'GET', url: `/api/v1/runs/${runId}/timeline?step_limit=1&call_limit=1`, headers: browserHeaders
    })
    expect(timeline.statusCode).toBe(200)
    const timelineData = dataOf(timeline.json())
    const stepPage = recordOf(timelineData.steps)
    const callPage = recordOf(timelineData.calls)
    expect(arrayField(stepPage, 'items')).toHaveLength(1)
    expect(arrayField(callPage, 'items')).toEqual([
      expect.objectContaining({ call_id: firstCall.call_id, step_ordinal: 1, call_ordinal: 1 })
    ])
    const stepCursor = stepPage.next_cursor
    const callCursor = callPage.next_cursor
    if (typeof stepCursor !== 'string' || typeof callCursor !== 'string') {
      throw new Error('Expected independent second Timeline pages.')
    }
    const secondTimeline = dataOf((await fixture.app.inject({
      method: 'GET',
      url: `/api/v1/runs/${runId}/timeline?step_limit=1&step_cursor=${encodeURIComponent(stepCursor)}&call_limit=1&call_cursor=${encodeURIComponent(callCursor)}`,
      headers: browserHeaders
    })).json())
    const secondStepPage = arrayField(recordOf(secondTimeline.steps), 'items')
    expect(secondStepPage).toHaveLength(1)
    expect(recordOf(recordOf(secondStepPage[0]).step)).toMatchObject({
      step_id: secondStep.step_id,
      step_ordinal: 2
    })
    expect(arrayField(recordOf(secondTimeline.calls), 'items')).toEqual([
      expect.objectContaining({ call_id: secondCall.call_id, step_ordinal: 2, call_ordinal: 1 })
    ])
    const wrongStepCollection = await fixture.app.inject({
      method: 'GET',
      url: `/api/v1/runs/${runId}/timeline?step_cursor=${encodeURIComponent(taskCursor)}&call_limit=1`,
      headers: browserHeaders
    })
    expect(wrongStepCollection.statusCode).toBe(400)
    expect(errorCode(wrongStepCollection.json())).toBe('PAGE_CURSOR_INVALID')
    const wrongCallCollection = await fixture.app.inject({
      method: 'GET',
      url: `/api/v1/runs/${runId}/timeline?call_cursor=${encodeURIComponent(taskCursor)}&step_limit=1`,
      headers: browserHeaders
    })
    expect(wrongCallCollection.statusCode).toBe(400)
    expect(errorCode(wrongCallCollection.json())).toBe('PAGE_CURSOR_INVALID')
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
