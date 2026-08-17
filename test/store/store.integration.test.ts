import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Type } from '@sinclair/typebox'
import { EventBus } from '../../apps/server/src/modules/events/event-bus.js'
import {
  compactionProjectionDigest,
  defaultContextBuildSettings
} from '../../apps/server/src/modules/context/builder.js'
import { ArtifactCoordinator } from '../../apps/server/src/modules/execution/artifact-coordinator.js'
import { openDatabase } from '../../apps/server/src/modules/store/database.js'
import { LensStore } from '../../apps/server/src/modules/store/store.js'

const temporary: string[] = []

afterEach(async () => {
  await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

describe('Store transactions', () => {
  it('preserves message idempotency and consumes FIFO PendingMessage once', async () => {
    const { store } = await createStore()
    const task = await store.createTask('Task')
    const agent = await store.createAgent({
      taskId: String(task.task_id),
      name: 'Agent',
      defaults: { model: 'test/model', modelReasoningEffort: 'medium', policyPreset: 'Read' },
      definitions: [capabilitySearchSnapshot]
    })
    const request = {
      agentId: String(agent.agent_id),
      clientId: 'sha256:client',
      idempotencyKey: 'message-1',
      requestDigest: 'sha256:request',
      text: 'hello'
    }
    const first = await store.enqueueMessage(request)
    const replay = await store.enqueueMessage(request)
    expect(replay).toEqual(first)
    expect(store.snapshot(100).pending_messages).toHaveLength(1)
    const step = await store.beginStep(String(first.run_id))
    expect(step.status).toBe('MODEL_STREAMING')
    expect(store.snapshot(100).pending_messages).toHaveLength(0)
    store.close()
  })

  it('derives subagent flags and child lists instead of persisting a second truth', async () => {
    const { store } = await createStore()
    const task = await store.createTask('Tree')
    const root = await store.createAgent({
      taskId: String(task.task_id), name: 'Root',
      defaults: { model: 'test/model', modelReasoningEffort: 'medium', policyPreset: 'Read' },
      definitions: [capabilitySearchSnapshot]
    })
    const child = await store.createAgent({
      taskId: String(task.task_id), parentAgentId: String(root.agent_id), name: 'Child',
      defaults: { model: 'test/model', modelReasoningEffort: 'medium', policyPreset: 'Read' },
      definitions: [capabilitySearchSnapshot]
    })
    expect(child.is_subagent).toBe(true)
    expect(store.agentDetail(String(root.agent_id)).agent).toMatchObject({
      is_subagent: false,
      subagent_list: [child.agent_id]
    })
    const childRun = await store.enqueueMessage({
      agentId: String(child.agent_id), clientId: 'sha256:client', idempotencyKey: 'child-run-1',
      requestDigest: 'sha256:child-run-1', text: 'continue'
    })
    const barrier = store.contextBuildSource(String(root.agent_id)).executive.subagents[0]
    expect(barrier).toMatchObject({
      agentId: child.agent_id,
      activeRunIds: [childRun.run_id]
    })
    expect(barrier?.source.digest).toMatch(/^sha256:[0-9a-f]{64}$/)
    store.close()
  })

  it('applies resolved Subagent defaults and never copies capabilities outside the Parent Assignment', async () => {
    const { store } = await createStore()
    const task = await store.createTask('Subagent defaults')
    const root = await store.createAgent({
      taskId: String(task.task_id), name: 'Root',
      defaults: { model: 'test/parent', modelReasoningEffort: 'low', policyPreset: 'Parent' },
      definitions: [capabilitySearchSnapshot]
    })
    const created = await store.createSubagent({
      parentAgentId: String(root.agent_id), name: 'Child', forkContext: 'none', initialMessage: 'start',
      model: 'test/child', modelReasoningEffort: 'high', policyPreset: 'Child',
      assignmentCapabilityIds: ['capability_search', 'system_echo']
    })
    const child = created.agent as Readonly<Record<string, unknown>>
    expect(child).toMatchObject({
      model_reference: 'test/child', model_reasoning_effort: 'high', policy_preset: 'Child'
    })
    expect(store.agentCapabilities(String(child.agent_id), 'assigned').items.map((item) => item.capability_id))
      .toEqual(['capability_search'])

    const idleChild = await store.createAgent({
      taskId: String(task.task_id), parentAgentId: String(root.agent_id), name: 'Idle Child',
      defaults: { model: 'test/child', modelReasoningEffort: 'high', policyPreset: 'Child' },
      definitions: [capabilitySearchSnapshot]
    })
    await store.refreshCapabilities(
      String(idleChild.agent_id), Number(idleChild.revision), [capabilitySearchSnapshot, echoSnapshot]
    )
    expect(store.agentCapabilities(String(idleChild.agent_id), 'assigned').items.map((item) => item.capability_id))
      .toEqual(['capability_search'])
    store.close()
  })

  it('accepts only complete model references with a normalized provider ID', async () => {
    const { store } = await createStore()
    const task = await store.createTask('Model references')
    await expect(store.createAgent({
      taskId: String(task.task_id), name: 'Invalid Root',
      defaults: { model: 'bare-model', modelReasoningEffort: 'medium', policyPreset: 'Read' },
      definitions: [capabilitySearchSnapshot]
    })).rejects.toMatchObject({ code: 'CONFIG_INVALID' })
    await expect(store.createAgent({
      taskId: String(task.task_id), name: 'Invalid Provider ID',
      defaults: { model: 'Test/model', modelReasoningEffort: 'medium', policyPreset: 'Read' },
      definitions: [capabilitySearchSnapshot]
    })).rejects.toMatchObject({ code: 'CONFIG_INVALID' })

    const root = await store.createAgent({
      taskId: String(task.task_id), name: 'Root',
      defaults: { model: 'test/model', modelReasoningEffort: 'medium', policyPreset: 'Read' },
      definitions: [capabilitySearchSnapshot]
    })
    await expect(store.createSubagent({
      parentAgentId: String(root.agent_id), name: 'Invalid Child', forkContext: 'none',
      model: 'bare-model', initialMessage: 'start'
    })).rejects.toMatchObject({ code: 'CONFIG_INVALID' })
    expect(store.taskAgents(String(task.task_id)).items).toHaveLength(1)
    store.close()
  })

  it('persists a streaming Call and yields its Result in original ordinal order', async () => {
    const { store } = await createStore()
    const task = await store.createTask('Agent loop')
    const agent = await store.createAgent({
      taskId: String(task.task_id), name: 'Agent',
      defaults: { model: 'test/model', modelReasoningEffort: 'medium', policyPreset: 'Read' },
      definitions: [capabilitySearchSnapshot, echoSnapshot]
    })
    const enqueued = await store.enqueueMessage({
      agentId: String(agent.agent_id), clientId: 'sha256:client', idempotencyKey: 'turn-1',
      requestDigest: 'sha256:turn-1', text: 'echo this'
    })
    const step = await store.beginStep(String(enqueued.run_id))
    const attempt = await store.prepareAgentAttempt({
      stepId: String(step.step_id), model: 'test/model', modelReasoningEffort: 'medium',
      reason: 'initial', inputDigest: 'sha256:input', projectionDigest: 'sha256:projection',
      configDigest: 'sha256:config', providerCache: { status: 'planned' }
    })
    await store.startModelAttempt(String(attempt.attempt_id), Number(attempt.revision))
    const call = await store.createStreamCall({
      attemptId: String(attempt.attempt_id), providerCallId: 'provider-call-1', toolOrdinal: 1,
      requestedCapability: 'capability_search', capabilityId: 'capability_search',
      definitionDigest: capabilitySearchSnapshot.definitionDigest,
      arguments: { query: 'echo', load: ['system_echo'] },
      policyValue: 'workspace_write', effectScope: 'workspace_write',
      concurrency: { safe: true, claims: [{ key: 'global:echo', access: 'read' }], reason: 'read' },
      initialState: 'QUEUED', errorCode: null
    })
    await store.closeModelStream({
      attemptId: String(attempt.attempt_id), text: '', thinking: '',
      toolParts: [{ part_id: 'part:1', type: 'tool_use', call_id: call.call_id }],
      usage: {
        inputTokens: 10, outputTokens: 2, contextWindowTokens: 100,
        cacheReadTokens: 7, cacheWriteTokens: 3
      }
    })
    expect(store.modelAttemptDetail(String(attempt.attempt_id), true)).toMatchObject({
      provider_cache: {
        status: 'planned',
        usage: {
          cache_read_input_tokens: 7,
          cache_write_input_tokens: 3,
          cache_hit_observed: true
        }
      }
    })
    await store.startCall(String(call.call_id), Number(call.revision))
    const result = await store.completeCall({
      callId: String(call.call_id), expectedRevision: Number(call.revision) + 1,
      outcome: 'success', text: 'hello', structured: null, truncated: false, errorCode: null
    })
    expect(result.outcome).toBe('success')
    const yielded = await store.yieldStepIfReady(String(step.step_id))
    expect(yielded.yielded).toBe(true)
    expect(store.stepCalls(String(step.step_id)).items[0]).toMatchObject({ state: 'YIELDED', call_ordinal: 1 })
    expect(store.contextPage(String(agent.agent_id), 'forward').items.map((item) => item.kind)).toEqual([
      'message', 'message', 'result'
    ])
    expect((store.readyRunForAgent(String(agent.agent_id)) as Readonly<Record<string, unknown>>).tool_continuation_pending).toBe(true)
    const executive = store.contextBuildSource(String(agent.agent_id)).executive
    expect(executive.supplementalEvidence.map((receipt) => receipt.kind))
      .toEqual(['ModelAttempt', 'WorkspaceReceipt'])
    expect(executive.supplementalEvidence[1]).toMatchObject({
      outcomeUnknown: false,
      source: { ids: [call.call_id, result.result_id] }
    })
    store.close()
  })

  it('returns a failed Tool Result after the full Call batch completes', async () => {
    const { store } = await createStore()
    const task = await store.createTask('Failed Tool Result')
    const agent = await store.createAgent({
      taskId: String(task.task_id), name: 'Agent',
      defaults: { model: 'test/model', modelReasoningEffort: 'medium', policyPreset: 'Read' },
      definitions: [capabilitySearchSnapshot, echoSnapshot]
    })
    const enqueued = await store.enqueueMessage({
      agentId: String(agent.agent_id), clientId: 'sha256:client', idempotencyKey: 'failed-result-1',
      requestDigest: 'sha256:failed-result-1', text: 'run both tools'
    })
    const step = await store.beginStep(String(enqueued.run_id))
    const attempt = await store.prepareAgentAttempt({
      stepId: String(step.step_id), model: 'test/model', modelReasoningEffort: 'medium',
      reason: 'initial', inputDigest: 'sha256:input', projectionDigest: 'sha256:projection',
      configDigest: 'sha256:config'
    })
    await store.startModelAttempt(String(attempt.attempt_id), Number(attempt.revision))
    const calls = []
    for (const ordinal of [1, 2]) {
      calls.push(await store.createStreamCall({
        attemptId: String(attempt.attempt_id), providerCallId: `provider-call-${ordinal}`,
        toolOrdinal: ordinal, requestedCapability: 'system_echo', capabilityId: 'system_echo',
        definitionDigest: echoSnapshot.definitionDigest, arguments: { text: String(ordinal) },
        policyValue: 'read_only', effectScope: 'read_only',
        concurrency: { safe: true, claims: [{ key: `global:echo:${ordinal}`, access: 'read' }], reason: 'read' },
        initialState: 'QUEUED', errorCode: null
      }))
    }
    await store.closeModelStream({
      attemptId: String(attempt.attempt_id), text: '', thinking: '',
      toolParts: calls.map((call, index) => ({
        part_id: `part:${index + 1}`, type: 'tool_use', call_id: call.call_id
      })),
      usage: { inputTokens: 10, outputTokens: 2, contextWindowTokens: 100 }
    })
    expect(store.modelAttemptDetail(String(attempt.attempt_id), true)).toMatchObject({
      provider_cache: {
        usage: {
          cache_read_input_tokens: null,
          cache_write_input_tokens: null,
          cache_hit_observed: null
        }
      }
    })
    await store.startCall(String(calls[1]?.call_id), Number(calls[1]?.revision))
    await store.completeCall({
      callId: String(calls[1]?.call_id), expectedRevision: Number(calls[1]?.revision) + 1,
      outcome: 'failed', text: 'tool failed', structured: null, truncated: false,
      errorCode: 'WORKER_FAILED'
    })
    expect((await store.yieldStepIfReady(String(step.step_id))).yielded).toBe(false)
    await store.startCall(String(calls[0]?.call_id), Number(calls[0]?.revision))
    await store.completeCall({
      callId: String(calls[0]?.call_id), expectedRevision: Number(calls[0]?.revision) + 1,
      outcome: 'success', text: 'tool succeeded', structured: null, truncated: false,
      errorCode: null
    })
    expect((await store.yieldStepIfReady(String(step.step_id))).yielded).toBe(true)
    expect(store.stepCalls(String(step.step_id)).items).toEqual([
      expect.objectContaining({ call_ordinal: 1, state: 'YIELDED', outcome: 'success' }),
      expect.objectContaining({ call_ordinal: 2, state: 'YIELDED', outcome: 'failed', error_code: 'WORKER_FAILED' })
    ])
    expect((store.readyRunForAgent(String(agent.agent_id)) as Readonly<Record<string, unknown>>))
      .toMatchObject({ status: 'READY', tool_continuation_pending: true })
    store.close()
  })

  it('retries only the latest Automatic Compaction failure and preserves pending work', async () => {
    const { store } = await createStore()
    const task = await store.createTask('Retry')
    const agent = await store.createAgent({
      taskId: String(task.task_id), name: 'Agent',
      defaults: { model: 'test/model', modelReasoningEffort: 'medium', policyPreset: 'Read' },
      definitions: [capabilitySearchSnapshot]
    })
    const enqueued = await store.enqueueMessage({
      agentId: String(agent.agent_id), clientId: 'sha256:client', idempotencyKey: 'retry-1',
      requestDigest: 'sha256:retry-1', text: 'pending'
    })
    store.database.prepare(`
      UPDATE runs SET status = 'FAILED', error_code = 'COMPACTION_FAILED', ended_at = ?, revision = revision + 1
      WHERE run_id = ?
    `).run(new Date().toISOString(), enqueued.run_id)
    const failed = store.runsPage(String(agent.agent_id)).items[0] as Readonly<Record<string, unknown>>
    const retry = await store.retryRun(String(agent.agent_id), String(enqueued.run_id), Number(failed.revision))
    expect(retry).toMatchObject({ status: 'READY', retry_of_run_id: enqueued.run_id })
    await expect(store.retryRun(String(agent.agent_id), String(enqueued.run_id), Number(failed.revision)))
      .rejects.toMatchObject({ code: 'RUN_NOT_RETRYABLE' })
    expect(store.snapshot(100).pending_messages).toHaveLength(1)
    store.close()
  })

  it('purges only archived Tasks and removes their owned graph', async () => {
    const { store } = await createStore()
    const task = await store.createTask('Purge')
    await store.createAgent({
      taskId: String(task.task_id), name: 'Agent',
      defaults: { model: 'test/model', modelReasoningEffort: 'medium', policyPreset: 'Read' },
      definitions: [capabilitySearchSnapshot]
    })
    const currentTask = store.taskDetail(String(task.task_id)).task as Readonly<Record<string, unknown>>
    await expect(store.purgeTask(String(task.task_id), Number(currentTask.revision)))
      .rejects.toMatchObject({ code: 'TASK_NOT_ARCHIVABLE' })
    const archived = await store.archiveTask(String(task.task_id), Number(currentTask.revision), null)
    await expect(store.purgeTask(String(task.task_id), Number(archived.revision)))
      .resolves.toMatchObject({ ok: true })
    expect(store.taskPage('all').items).toHaveLength(0)
    store.close()
  })

  it('records a visible side-effect ledger when a model stream fails after creating a Call', async () => {
    const { store } = await createStore()
    const task = await store.createTask('Failure ledger')
    const agent = await store.createAgent({
      taskId: String(task.task_id), name: 'Agent',
      defaults: { model: 'test/model', modelReasoningEffort: 'medium', policyPreset: 'Read' },
      definitions: [capabilitySearchSnapshot, echoSnapshot]
    })
    const enqueued = await store.enqueueMessage({
      agentId: String(agent.agent_id), clientId: 'sha256:client', idempotencyKey: 'failure-1',
      requestDigest: 'sha256:failure-1', text: 'call then fail'
    })
    const step = await store.beginStep(String(enqueued.run_id))
    const attempt = await store.prepareAgentAttempt({
      stepId: String(step.step_id), model: 'test/model', modelReasoningEffort: 'medium',
      reason: 'initial', inputDigest: 'sha256:input', projectionDigest: 'sha256:projection',
      configDigest: 'sha256:config'
    })
    await store.startModelAttempt(String(attempt.attempt_id), Number(attempt.revision))
    const call = await store.createStreamCall({
      attemptId: String(attempt.attempt_id), providerCallId: 'provider-call-failed', toolOrdinal: 1,
      requestedCapability: 'system_echo', capabilityId: 'system_echo',
      definitionDigest: echoSnapshot.definitionDigest, arguments: { text: 'hello' },
      policyValue: 'read_only', effectScope: 'read_only',
      concurrency: { safe: true, claims: [{ key: 'global:echo', access: 'read' }], reason: 'read' },
      initialState: 'QUEUED', errorCode: null
    })
    await store.startCall(String(call.call_id), Number(call.revision))
    const reviewing = await store.createStreamCall({
      attemptId: String(attempt.attempt_id), providerCallId: 'provider-review-failed', toolOrdinal: 2,
      requestedCapability: 'system_echo', capabilityId: 'system_echo',
      definitionDigest: echoSnapshot.definitionDigest, arguments: { text: 'review' },
      policyValue: 'auto_approve', effectScope: 'read_only',
      concurrency: { safe: true, claims: [{ key: 'global:review', access: 'read' }], reason: 'review' },
      initialState: 'WAITING_REVIEW', errorCode: null
    })
    const cancelled = await store.failModelStream(
      String(attempt.attempt_id), 'MODEL_STREAM_FAILED', 'partial'
    )
    expect(cancelled).toEqual({
      executingCallIds: [call.call_id],
      autoReviewCallIds: [reviewing.call_id]
    })
    expect(store.callDetail(String(call.call_id)).summary).toMatchObject({
      state: 'COMPLETED', outcome: 'interrupted', outcome_unknown: true
    })
    expect(store.callDetail(String(reviewing.call_id)).summary).toMatchObject({
      state: 'COMPLETED', outcome: 'cancelled', auto_review_passed: false
    })
    const context = store.contextPage(String(agent.agent_id), 'forward').items
    const ledger = context.at(-1) as Readonly<Record<string, unknown>>
    const ledgerMessage = store.messageDocument(String(ledger.source_id))
    expect(ledgerMessage).toMatchObject({
      structured: {
        type: 'side_effect_ledger',
        attempt_id: attempt.attempt_id
      }
    })
    const ledgerStructured = ledgerMessage.structured as Readonly<Record<string, unknown>>
    expect(typeof ledgerStructured.partial_assistant_message_id).toBe('string')
    store.close()
  })

  it('cancels a Run atomically and returns the active Provider and Worker abort targets', async () => {
    const { store } = await createStore()
    const task = await store.createTask('Cancel Run')
    const agent = await store.createAgent({
      taskId: String(task.task_id), name: 'Agent',
      defaults: { model: 'test/model', modelReasoningEffort: 'medium', policyPreset: 'Read' },
      definitions: [capabilitySearchSnapshot, echoSnapshot]
    })
    const enqueued = await store.enqueueMessage({
      agentId: String(agent.agent_id), clientId: 'sha256:client', idempotencyKey: 'cancel-run-1',
      requestDigest: 'sha256:cancel-run-1', text: 'start work'
    })
    const step = await store.beginStep(String(enqueued.run_id))
    const attempt = await store.prepareAgentAttempt({
      stepId: String(step.step_id), model: 'test/model', modelReasoningEffort: 'medium',
      reason: 'initial', inputDigest: 'sha256:input', projectionDigest: 'sha256:projection',
      configDigest: 'sha256:config'
    })
    await store.startModelAttempt(String(attempt.attempt_id), Number(attempt.revision))
    const executing = await store.createStreamCall({
      attemptId: String(attempt.attempt_id), providerCallId: 'provider-cancel-executing', toolOrdinal: 1,
      requestedCapability: 'system_echo', capabilityId: 'system_echo',
      definitionDigest: echoSnapshot.definitionDigest, arguments: { text: 'running' },
      policyValue: 'read_only', effectScope: 'workspace_write',
      concurrency: { safe: true, claims: [{ key: 'global:cancel', access: 'write' }], reason: 'test' },
      initialState: 'QUEUED', errorCode: null
    })
    await store.startCall(String(executing.call_id), Number(executing.revision))
    const reviewing = await store.createStreamCall({
      attemptId: String(attempt.attempt_id), providerCallId: 'provider-cancel-review', toolOrdinal: 2,
      requestedCapability: 'system_echo', capabilityId: 'system_echo',
      definitionDigest: echoSnapshot.definitionDigest, arguments: { text: 'review' },
      policyValue: 'auto_approve', effectScope: 'read_only',
      concurrency: { safe: true, claims: [{ key: 'global:review', access: 'read' }], reason: 'test' },
      initialState: 'WAITING_REVIEW', errorCode: null
    })
    const currentRun = store.runsPage(String(agent.agent_id)).items[0] as Readonly<Record<string, unknown>>

    const cancelled = await store.cancelRun(
      String(agent.agent_id), String(enqueued.run_id), Number(currentRun.revision)
    )

    expect(cancelled.run).toMatchObject({ status: 'CANCELLED', error_code: 'WORKER_CANCELLED' })
    expect(cancelled.activeAttemptIds).toEqual([attempt.attempt_id])
    expect(cancelled.executingCallIds).toEqual([executing.call_id])
    expect(cancelled.autoReviewCallIds).toEqual([reviewing.call_id])
    expect(store.modelAttemptDetail(String(attempt.attempt_id), false)).toMatchObject({ status: 'CANCELLED' })
    expect(store.callDetail(String(executing.call_id)).summary).toMatchObject({
      state: 'COMPLETED', outcome: 'cancelled', outcome_unknown: true, error_code: 'OUTCOME_UNKNOWN'
    })
    expect(store.callDetail(String(reviewing.call_id)).summary).toMatchObject({
      state: 'COMPLETED', outcome: 'cancelled', outcome_unknown: false,
      auto_review_passed: false
    })
    expect(store.database.prepare(`
      SELECT auto_review_passed FROM calls WHERE call_id = ?
    `).get(reviewing.call_id)).toEqual({ auto_review_passed: 0 })
    const partitions = store.stepPartitions(String(step.step_id)).items
    expect(partitions.length).toBeGreaterThan(0)
    expect(partitions.every((partition) =>
      partition.is_closed === true && typeof partition.completed_at === 'string'
    )).toBe(true)
    expect(store.contextPage(String(agent.agent_id), 'forward').items).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'message' })
    ]))
    const ledgers = store.database.prepare(`
      SELECT termination_kind FROM attempt_side_effect_ledgers WHERE attempt_id = ?
    `).all(attempt.attempt_id)
    expect(ledgers).toEqual([{ termination_kind: 'cancelled' }])
    store.close()
  })

  it('audits Context Override targets and applies Override text before preview projection', async () => {
    const { store } = await createStore()
    const task = await store.createTask('Overrides')
    const agent = await store.createAgent({
      taskId: String(task.task_id), name: 'Agent', initialPrompt: 'original system text',
      defaults: { model: 'test/model', modelReasoningEffort: 'medium', policyPreset: 'Read' },
      definitions: [capabilitySearchSnapshot]
    })
    const context = store.contextPage(String(agent.agent_id), 'forward')
    const item = context.items[0] as Readonly<Record<string, unknown>>
    const targets = store.contextOverrideTargets(String(agent.agent_id), String(item.turn_group_id))
    const groupTarget = targets.items.find((target) => target.target_kind === 'turn_group') as Readonly<Record<string, unknown>>
    const override = await store.createContextOverride({
      agentId: String(agent.agent_id), turnGroupId: String(item.turn_group_id),
      targetKind: 'turn_group', targetKey: String(item.turn_group_id), mode: 'replace',
      bodyText: 'replacement text', sourceDigest: String(groupTarget.source_digest),
      expectedContextRevision: Number(context.collection_revision)
    })
    const updatedTargets = store.contextOverrideTargets(String(agent.agent_id), String(item.turn_group_id))
    expect(updatedTargets.items.every((target) => target.can_create === false)).toBe(true)
    const preview = store.contextPreview(
      String(agent.agent_id), Number(updatedTargets.collection_revision), 'sha256:config', 'sha256:registry'
    )
    expect(preview.provider_neutral_segments).toEqual([
      expect.objectContaining({ text: 'replacement text' })
    ])
    const firstSource = store.contextBuildSource(String(agent.agent_id), {
      configDigest: 'sha256:config', registryDigest: 'sha256:registry',
      settings: defaultContextBuildSettings()
    })
    const secondSource = store.contextBuildSource(String(agent.agent_id), {
      configDigest: 'sha256:config', registryDigest: 'sha256:registry',
      settings: defaultContextBuildSettings()
    })
    expect(firstSource.contextSource).toMatchObject({ id: 'core.context-source', version: '1' })
    expect(firstSource.contextSource.source_map_digest).toMatch(/^sha256:/)
    expect(secondSource.projectionDigest).toBe(firstSource.projectionDigest)
    expect(secondSource.sourceViewDigest).toBe(firstSource.sourceViewDigest)
    const changed = await store.updateContextOverride(
      String(override.context_override_id), Number(override.revision), 'append_note', 'note'
    )
    await expect(store.deleteContextOverride(String(changed.context_override_id), Number(changed.revision)))
      .resolves.toEqual({ ok: true })
    store.close()
  })

  it('projects an oversized Work Context without changing Full Context facts or revision', async () => {
    const { store } = await createStore()
    const task = await store.createTask('Work Context projection')
    const original = 'x'.repeat(400)
    const agent = await store.createAgent({
      taskId: String(task.task_id), name: 'Agent', initialPrompt: original,
      defaults: { model: 'test/model', modelReasoningEffort: 'medium', policyPreset: 'Read' },
      definitions: [capabilitySearchSnapshot]
    })
    const before = store.contextPage(String(agent.agent_id), 'forward')
    const preview = store.contextPreview(
      String(agent.agent_id),
      Number(before.collection_revision),
      'sha256:config',
      'sha256:registry',
      {
        ...defaultContextBuildSettings(),
        contextWindowTokens: 100,
        inputThresholdTokens: 70,
        outputReserveTokens: 1,
        safetyMarginTokens: 1,
        limits: {
          ...defaultContextBuildSettings().limits,
          snipTriggerTokens: 10,
          snipRetainedTokens: 6
        }
      }
    )
    expect(preview.budget_decision).toBe('local_project')
    const projectedSegment = (preview.provider_neutral_segments as readonly Readonly<Record<string, unknown>>[])[0]
    expect(typeof projectedSegment?.text).toBe('string')
    expect(String(projectedSegment?.text)).not.toContain(original)
    expect(store.contextPage(String(agent.agent_id), 'forward')).toEqual(before)
    expect(store.database.prepare('SELECT COUNT(*) FROM projection_decisions').pluck().get()).toBe(0)
    store.close()
  })

  it('extends the active Work Context after BeginStep without re-snipping prior text', async () => {
    const { store } = await createStore()
    const task = await store.createTask('Incremental Work Context')
    const original = 'x'.repeat(400)
    const agent = await store.createAgent({
      taskId: String(task.task_id), name: 'Agent', initialPrompt: original,
      defaults: { model: 'test/model', modelReasoningEffort: 'medium', policyPreset: 'Read' },
      definitions: [capabilitySearchSnapshot]
    })
    const settings = {
      ...defaultContextBuildSettings(),
      contextWindowTokens: 100,
      inputThresholdTokens: 70,
      outputReserveTokens: 1,
      safetyMarginTokens: 1,
      limits: {
        ...defaultContextBuildSettings().limits,
        snipTriggerTokens: 10,
        snipRetainedTokens: 6
      }
    }
    const options = {
      configDigest: 'sha256:config',
      registryDigest: 'sha256:registry',
      settings
    }
    const first = store.contextBuildSource(String(agent.agent_id), options)
    expect(first.budgetPlan.decision).toBe('local_project')
    expect(first.projectionDecisions.map((decision) => decision.stage)).toContain('snip')

    const enqueued = await store.enqueueMessage({
      agentId: String(agent.agent_id), clientId: 'sha256:client', idempotencyKey: 'incremental-1',
      requestDigest: 'sha256:incremental-1', text: 'new message'
    })
    await store.beginStep(String(enqueued.run_id))
    const second = store.contextBuildSource(String(agent.agent_id), options)
    expect(second.budgetPlan.decision).toBe('reuse')
    expect(second.projectionDecisions.map((decision) => decision.stage)).not.toContain('snip')
    expect(second.providerNeutralSegments[0]?.text).toBe(first.providerNeutralSegments[0]?.text)
    store.close()
  })

  it('forks Context into an independent Agent and copies cross-Agent message bodies per target', async () => {
    const { store } = await createStore()
    const task = await store.createTask('Agent family')
    const root = await store.createAgent({
      taskId: String(task.task_id), name: 'Root', initialPrompt: 'shared context',
      defaults: { model: 'test/model', modelReasoningEffort: 'medium', policyPreset: 'Read' },
      definitions: [capabilitySearchSnapshot, echoSnapshot]
    })
    const rootContext = store.contextPage(String(root.agent_id), 'forward')
    const sourceItem = rootContext.items[0] as Readonly<Record<string, unknown>>
    const fork = await store.forkContext({
      agentId: String(root.agent_id), throughTurnGroupId: String(sourceItem.turn_group_id),
      expectedContextRevision: Number(rootContext.collection_revision), name: 'Fork'
    })
    expect(fork).toMatchObject({ is_subagent: false, parent_agent_id: null })
    const forkItem = store.contextPage(String(fork.agent_id), 'forward').items[0] as Readonly<Record<string, unknown>>
    expect(forkItem.source_id).not.toBe(sourceItem.source_id)
    expect(store.messageDocument(String(forkItem.source_id)).body_text).toBe('shared context')

    const first = await store.createSubagent({
      parentAgentId: String(root.agent_id), name: 'First', forkContext: 'none', initialMessage: 'start'
    })
    const second = await store.createSubagent({
      parentAgentId: String(root.agent_id), name: 'Second', forkContext: 'none', initialPrompt: 'prompt'
    })
    const firstAgent = first.agent as Readonly<Record<string, unknown>>
    const secondAgent = second.agent as Readonly<Record<string, unknown>>
    const deliveries = await store.broadcastSubagentMessage(String(root.agent_id), 'broadcast')
    expect(deliveries.map((item) => item.agent_id)).toEqual([firstAgent.agent_id, secondAgent.agent_id])
    expect(new Set(deliveries.map((item) => item.message_id)).size).toBe(2)
    const childBroadcast = await store.broadcastSubagentMessage(String(firstAgent.agent_id), 'status')
    expect(childBroadcast.map((item) => item.agent_id)).toEqual([root.agent_id, secondAgent.agent_id])
    store.close()
  })

  it('commits a completed Compaction Attempt and preserves the uncompressed tail', async () => {
    const { store } = await createStore()
    const task = await store.createTask('Compaction')
    const agent = await store.createAgent({
      taskId: String(task.task_id), name: 'Agent', initialPrompt: 'old system context',
      defaults: { model: 'test/model', modelReasoningEffort: 'medium', policyPreset: 'Read' },
      definitions: [capabilitySearchSnapshot]
    })
    const enqueued = await store.enqueueMessage({
      agentId: String(agent.agent_id), clientId: 'sha256:client', idempotencyKey: 'compact-1',
      requestDigest: 'sha256:compact-1', text: 'new goal'
    })
    const step = await store.beginStep(String(enqueued.run_id))
    const modelAttempt = await store.prepareAgentAttempt({
      stepId: String(step.step_id), model: 'test/model', modelReasoningEffort: 'medium',
      reason: 'initial', inputDigest: 'sha256:input', projectionDigest: 'sha256:projection',
      configDigest: 'sha256:config'
    })
    await store.startModelAttempt(String(modelAttempt.attempt_id), Number(modelAttempt.revision))
    await store.closeModelStream({
      attemptId: String(modelAttempt.attempt_id), text: 'answer', thinking: '', toolParts: []
    })
    const before = store.contextPage(String(agent.agent_id), 'forward')
    const first = before.items[0] as Readonly<Record<string, unknown>>
    const pivot = before.items.find((item) => item.turn_group_id !== first.turn_group_id) as Readonly<Record<string, unknown>>
    const targets = store.contextOverrideTargets(String(agent.agent_id), String(pivot.turn_group_id))
    const groupTarget = targets.items.find((item) => item.target_kind === 'turn_group') as Readonly<Record<string, unknown>>
    await store.createContextOverride({
      agentId: String(agent.agent_id), turnGroupId: String(pivot.turn_group_id),
      targetKind: 'turn_group', targetKey: String(pivot.turn_group_id), mode: 'append_note',
      bodyText: 'preserved note', sourceDigest: String(groupTarget.source_digest),
      expectedContextRevision: Number(before.collection_revision)
    })
    const current = store.contextPage(String(agent.agent_id), 'forward')
    const source = store.manualCompactionSource(
      String(agent.agent_id), Number(current.collection_revision), String(pivot.turn_group_id)
    )
    const operationId = 'operation:test-compaction'
    const compactionAttempt = await store.prepareManualCompactionAttempt({
      agentId: String(agent.agent_id), operationId, model: 'test/model', modelReasoningEffort: 'medium',
      contextRevision: Number(source.context_revision), contextHighWater: Number(source.context_high_water),
      inputDigest: String(source.input_digest),
      projectionDigest: compactionProjectionDigest(source.segments), configDigest: 'sha256:config',
      preparation: {
        sourceDigest: 'sha256:compaction-source',
        profileId: 'test-profile',
        profileVersion: 1,
        profileDigest: 'sha256:profile',
        providerRequestDigest: 'sha256:provider-request',
        preparationDigest: 'sha256:preparation',
        metadata: {
          config_digest: 'sha256:config',
          context_source: source.context_source,
          context_budget_plan_digest: 'sha256:budget-plan'
        }
      }
    })
    await store.startModelAttempt(String(compactionAttempt.attempt_id), Number(compactionAttempt.revision))
    await store.completeCompactionAttempt(String(compactionAttempt.attempt_id), 'summary of old context')
    const committed = await store.commitManualCompaction({
      agentId: String(agent.agent_id), attemptId: String(compactionAttempt.attempt_id), operationId,
      pivotTurnGroupId: String(source.pivot_turn_group_id),
      sourceContextRevision: Number(source.context_revision), sourceContextHighWater: Number(source.context_high_water)
    })
    expect(committed).toMatchObject({ changed: true, operation_id: operationId })
    const compactionMessage = store.database.prepare(`
      SELECT structured_json FROM messages WHERE body_text = 'summary of old context'
    `).get() as Readonly<Record<string, unknown>>
    const compactionMetadata = JSON.parse(String(compactionMessage.structured_json)) as Readonly<Record<string, unknown>>
    expect(compactionMetadata).toMatchObject({
      kind: 'compaction',
      format_version: 1,
      trigger_reason: 'manual',
      operation_id: operationId,
      attempt_id: compactionAttempt.attempt_id,
      source_session_id: source.session_id,
      source_context_revision: source.context_revision,
      source_context_high_water: source.context_high_water,
      pivot_turn_group_id: source.pivot_turn_group_id,
      summarized_range: { first_ordinal: 1 },
      preserved_range: { first_ordinal: pivot.ordinal },
      context_source: source.context_source,
      context_projection_digest: compactionProjectionDigest(source.segments),
      context_budget_plan_digest: 'sha256:budget-plan',
      tokenizer_id: 'unavailable',
      provider_id: 'test',
      model_reference: 'test/model',
      config_digest: 'sha256:config',
      source_digest: 'sha256:compaction-source',
      profile_id: 'test-profile',
      profile_version: 1,
      profile_digest: 'sha256:profile',
      provider_request_digest: 'sha256:provider-request',
      preparation_digest: 'sha256:preparation'
    })
    const expectedSummarizedGroups = [...new Set(current.items
      .filter((item) => Number(item.ordinal) < Number(pivot.ordinal))
      .map((item) => String(item.turn_group_id)))]
    const expectedPreservedGroups = [...new Set(current.items
      .filter((item) => Number(item.ordinal) >= Number(pivot.ordinal))
      .map((item) => String(item.turn_group_id)))]
    expect((compactionMetadata.summarized_range as Readonly<Record<string, unknown>>).turn_group_ids)
      .toEqual(expectedSummarizedGroups)
    expect((compactionMetadata.preserved_range as Readonly<Record<string, unknown>>).turn_group_ids)
      .toEqual(expectedPreservedGroups)
    expect(store.contextBuildSource(String(agent.agent_id)).messages.map((message) => message.text)).toEqual([
      'summary of old context', 'new goal\n\n[Context note]\npreserved note', 'answer'
    ])
    const rebuilt = store.contextBuildSource(String(agent.agent_id))
    expect(rebuilt.contextRevision).toBe(Number(source.context_revision) + 1)
    expect(rebuilt.contextRevision).toBeGreaterThan(Number(source.context_revision))
    expect(rebuilt.workContextRevision).toBeGreaterThan(Number(source.work_context_revision))
    expect(rebuilt.workContextDigest).not.toBe(String(source.work_context_digest))
    const copiedOverrides = store.contextOverrides(String(agent.agent_id)).items
      .filter((item) => item.body_text === 'preserved note')
    expect(copiedOverrides).toHaveLength(2)
    expect(new Set(copiedOverrides.map((item) => item.turn_group_id)).size).toBe(2)
    store.close()
  })

  it('caches Projection Decisions best-effort without mutating business revisions', async () => {
    const { store } = await createStore()
    const task = await store.createTask('Projection cache')
    const agent = await store.createAgent({
      taskId: String(task.task_id), name: 'Agent',
      defaults: { model: 'test/model', modelReasoningEffort: 'medium', policyPreset: 'Read' },
      definitions: [capabilitySearchSnapshot],
      initialPrompt: 'system context'
    })
    const other = await store.createAgent({
      taskId: String(task.task_id), name: 'Other',
      defaults: { model: 'test/model', modelReasoningEffort: 'medium', policyPreset: 'Read' },
      definitions: [capabilitySearchSnapshot],
      initialPrompt: 'other context'
    })
    const context = store.contextPage(String(agent.agent_id), 'forward')
    const anchor = context.items[0] as Readonly<Record<string, unknown>>
    const otherContext = store.contextPage(String(other.agent_id), 'forward')
    const otherAnchor = otherContext.items[0] as Readonly<Record<string, unknown>>
    const stateBefore = store.database.prepare(
      'SELECT state_revision FROM instance_state WHERE singleton_id = 1'
    ).pluck().get() as number
    const revisionBefore = context.collection_revision
    const cached = await store.cacheProjectionDecisions(String(agent.agent_id), [
      {
        anchor_context_item_id: String(anchor.context_item_id),
        stage: 'snip' as const,
        decision_key: 'snip:item:part',
        source_set_digest: 'sha256:source',
        override_set_digest: 'sha256:no-overrides',
        tokenizer_id: 'test-char-tokenizer',
        stage_version: 'projection-v1',
        config_digest: 'sha256:config',
        decision_json: { stage: 'snip', reason: 'first' }
      },
      {
        anchor_context_item_id: 'missing:item',
        stage: 'snip' as const,
        decision_key: 'snip:missing',
        source_set_digest: 'sha256:source',
        override_set_digest: 'sha256:no-overrides',
        tokenizer_id: 'test-char-tokenizer',
        stage_version: 'projection-v1',
        config_digest: 'sha256:config',
        decision_json: { stage: 'snip' }
      },
      {
        anchor_context_item_id: String(otherAnchor.context_item_id),
        stage: 'snip' as const,
        decision_key: 'snip:other',
        source_set_digest: 'sha256:source',
        override_set_digest: 'sha256:no-overrides',
        tokenizer_id: 'test-char-tokenizer',
        stage_version: 'projection-v1',
        config_digest: 'sha256:config',
        decision_json: { stage: 'snip' }
      }
    ])
    expect(cached).toEqual({ cached: 1, rejected: ['snip:missing', 'snip:other'] })
    const stateAfter = store.database.prepare(
      'SELECT state_revision FROM instance_state WHERE singleton_id = 1'
    ).pluck().get() as number
    expect(stateAfter).toBe(stateBefore)
    expect(store.contextPage(String(agent.agent_id), 'forward').collection_revision).toBe(revisionBefore)
    const persisted = store.projectionDecisionsForAgent(String(agent.agent_id)).items
    expect(persisted).toHaveLength(1)
    expect(persisted[0]).toMatchObject({
      anchor_context_item_id: String(anchor.context_item_id),
      stage: 'snip',
      decision_key: 'snip:item:part',
      tokenizer_id: 'test-char-tokenizer',
      config_digest: 'sha256:config'
    })
    await store.cacheProjectionDecisions(String(agent.agent_id), [{
      anchor_context_item_id: String(anchor.context_item_id),
      stage: 'snip' as const,
      decision_key: 'snip:item:part',
      source_set_digest: 'sha256:source-v2',
      override_set_digest: 'sha256:overrides',
      tokenizer_id: 'test-char-tokenizer',
      stage_version: 'projection-v2',
      config_digest: 'sha256:config-v2',
      decision_json: { stage: 'snip', reason: 'second' }
    }])
    const updated = store.projectionDecisionsForAgent(String(agent.agent_id)).items
    expect(updated).toHaveLength(1)
    expect(updated[0]).toMatchObject({
      source_set_digest: 'sha256:source-v2',
      override_set_digest: 'sha256:overrides',
      stage_version: 'projection-v2'
    })
    await store.resetProjection(String(agent.agent_id), Number(store.contextPage(String(agent.agent_id), 'forward').collection_revision))
    expect(store.projectionDecisionsForAgent(String(agent.agent_id)).items).toHaveLength(0)
    store.close()
  })

  it('exposes loaded definitions with prompt_instruction surfaces for Prompt assembly', async () => {
    const { store } = await createStore()
    const task = await store.createTask('Prompt surfaces')
    const agent = await store.createAgent({
      taskId: String(task.task_id), name: 'Agent',
      defaults: { model: 'test/model', modelReasoningEffort: 'medium', policyPreset: 'Read' },
      definitions: [capabilitySearchSnapshot, promptInstructionSnapshot]
    })
    const definitions = store.loadedCapabilityDefinitions(String(agent.agent_id))
    expect(definitions.map((definition) => definition.id)).toEqual(
      expect.arrayContaining(['capability_search', 'guided_echo'])
    )
    const instruction = definitions.find((definition) => definition.id === 'guided_echo')
    expect(instruction).toBeDefined()
    if (instruction === undefined) throw new Error('guided_echo definition missing')
    expect(instruction).toMatchObject({
      modelSurfaces: ['prompt_instruction'],
      promptText: 'Always confirm the echoed text verbatim.'
    })
    store.close()
  })

  it('serializes Context edits behind the Context preparation lock', async () => {
    const { store } = await createStore()
    const task = await store.createTask('Preparation lock')
    const agent = await store.createAgent({
      taskId: String(task.task_id), name: 'Agent',
      defaults: { model: 'test/model', modelReasoningEffort: 'medium', policyPreset: 'Read' },
      definitions: [capabilitySearchSnapshot],
      initialPrompt: 'system context'
    })
    const context = store.contextPage(String(agent.agent_id), 'forward')
    const item = context.items[0] as Readonly<Record<string, unknown>>
    const targets = store.contextOverrideTargets(String(agent.agent_id), String(item.turn_group_id))
    const groupTarget = targets.items.find((target) => target.target_kind === 'turn_group') as
      Readonly<Record<string, unknown>>
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const lockPromise = store.withContextPreparationLock(String(agent.agent_id), () => gate)
    let editFinished = false
    const editPromise = store.createContextOverride({
      agentId: String(agent.agent_id),
      turnGroupId: String(item.turn_group_id),
      targetKind: 'turn_group',
      targetKey: String(item.turn_group_id),
      mode: 'replace',
      bodyText: 'locked replacement',
      sourceDigest: String(groupTarget.source_digest),
      expectedContextRevision: Number(context.collection_revision)
    }).then((result) => {
      editFinished = true
      return result
    })
    await new Promise((resolveWait) => setTimeout(resolveWait, 50))
    expect(editFinished).toBe(false)
    release()
    await lockPromise
    await editPromise
    expect(editFinished).toBe(true)
    const preview = store.contextPreview(
      String(agent.agent_id), Number(store.contextPage(String(agent.agent_id), 'forward').collection_revision),
      'sha256:config', 'sha256:registry'
    )
    expect(preview.provider_neutral_segments).toEqual([
      expect.objectContaining({ text: 'locked replacement' })
    ])
    store.close()
  })

  it('preserves an incomplete Tool ordinal without creating a Call or renumbering later Calls', async () => {
    const { store } = await createStore()
    const task = await store.createTask('Ordinal ledger')
    const agent = await store.createAgent({
      taskId: String(task.task_id), name: 'Agent',
      defaults: { model: 'test/model', modelReasoningEffort: 'medium', policyPreset: 'Read' },
      definitions: [capabilitySearchSnapshot, echoSnapshot]
    })
    const enqueued = await store.enqueueMessage({
      agentId: String(agent.agent_id), clientId: 'sha256:client', idempotencyKey: 'ordinal-1',
      requestDigest: 'sha256:ordinal-1', text: 'tools'
    })
    const step = await store.beginStep(String(enqueued.run_id))
    const attempt = await store.prepareAgentAttempt({
      stepId: String(step.step_id), model: 'test/model', modelReasoningEffort: 'medium',
      reason: 'initial', inputDigest: 'sha256:input', projectionDigest: 'sha256:projection',
      configDigest: 'sha256:config'
    })
    await store.startModelAttempt(String(attempt.attempt_id), Number(attempt.revision))
    await store.recordIncompleteToolOrdinal({
      attemptId: String(attempt.attempt_id), providerCallId: 'provider-incomplete', toolOrdinal: 1
    })
    const call = await store.createStreamCall({
      attemptId: String(attempt.attempt_id), providerCallId: 'provider-complete', toolOrdinal: 2,
      requestedCapability: 'system_echo', capabilityId: 'system_echo',
      definitionDigest: echoSnapshot.definitionDigest, arguments: { text: 'hello' },
      policyValue: 'read_only', effectScope: 'read_only',
      concurrency: { safe: true, claims: [{ key: 'global:echo', access: 'read' }], reason: 'read' },
      initialState: 'QUEUED', errorCode: null
    })
    expect(call.call_ordinal).toBe(2)
    expect(store.database.prepare(`
      SELECT disposition FROM attempt_tool_ordinals WHERE attempt_id = ? ORDER BY tool_ordinal
    `).pluck().all(attempt.attempt_id)).toEqual(['incomplete', 'call'])
    store.close()
  })

  it('freezes provider retry input and remaps fallback from the same source view', async () => {
    const { store } = await createStore()
    const task = await store.createTask('Fixed retry input')
    const agent = await store.createAgent({
      taskId: String(task.task_id), name: 'Agent',
      defaults: { model: 'test/model', modelReasoningEffort: 'medium', policyPreset: 'Read' },
      definitions: [capabilitySearchSnapshot, deferredEchoSnapshot]
    })
    await store.setLoadedCapabilities(
      String(agent.agent_id), Number(agent.revision), ['deferred_echo'], true
    )
    const enqueued = await store.enqueueMessage({
      agentId: String(agent.agent_id), clientId: 'sha256:client', idempotencyKey: 'fixed-retry-1',
      requestDigest: 'sha256:fixed-retry-1', text: 'retry'
    })
    const step = await store.beginStep(String(enqueued.run_id))
    const initial = await store.prepareAgentAttempt({
      stepId: String(step.step_id), model: 'test/model', modelReasoningEffort: 'medium',
      reason: 'initial', inputDigest: 'sha256:input', projectionDigest: 'sha256:projection',
      configDigest: 'sha256:config',
      contextBudgetPlan: { budget_verified: true, decision: 'proceed', available_input_tokens: 100 },
      promptPrefixManifest: [{ segment_type: 'system', digest: 'sha256:prefix-initial' }],
      providerCache: { status: 'eligible', provider_visible_fingerprint: 'sha256:cache-initial' }
    })
    const initialDetail = store.modelAttemptDetail(String(initial.attempt_id), true)
    await store.startModelAttempt(String(initial.attempt_id), Number(initial.revision))
    await store.failAgentAttemptForRetry(String(initial.attempt_id), 'MODEL_STREAM_FAILED')
    const retry = await store.prepareAgentAttempt({
      stepId: String(step.step_id), model: 'test/model', modelReasoningEffort: 'medium',
      reason: 'provider_retry', inputDigest: 'sha256:ignored', projectionDigest: 'sha256:ignored',
      configDigest: 'sha256:ignored', sourceAttemptId: String(initial.attempt_id),
      contextBudgetPlan: { decision: 'compact' },
      promptPrefixManifest: [{ segment_type: 'changed' }],
      providerCache: { status: 'changed' }
    })
    const retryDetail = store.modelAttemptDetail(String(retry.attempt_id), true)
    expect(retryDetail).toMatchObject({
      input_digest: initialDetail.input_digest,
      context_projection_digest: initialDetail.context_projection_digest,
      context_budget_plan: initialDetail.context_budget_plan,
      prompt_prefix_manifest: initialDetail.prompt_prefix_manifest,
      provider_cache: initialDetail.provider_cache
    })
    await store.startModelAttempt(String(retry.attempt_id), Number(retry.revision))
    await store.failAgentAttemptForRetry(String(retry.attempt_id), 'MODEL_STREAM_FAILED')
    const currentAgent = store.agentDetail(String(agent.agent_id)).agent as Readonly<Record<string, unknown>>
    await store.setLoadedCapabilities(
      String(agent.agent_id), Number(currentAgent.revision), ['deferred_echo'], false
    )
    await expect(store.prepareAgentAttempt({
      stepId: String(step.step_id), model: 'fallback/model', modelReasoningEffort: 'medium',
      reason: 'fallback', inputDigest: 'sha256:changed', projectionDigest: 'sha256:changed',
      configDigest: 'sha256:new-config', sourceAttemptId: String(retry.attempt_id),
      preparation: {
        sourceDigest: 'sha256:wrong-agent-source', profileId: 'fallback', profileVersion: 1,
        profileDigest: 'sha256:fallback-profile', providerRequestDigest: 'sha256:fallback-request',
        preparationDigest: 'sha256:fallback-preparation', metadata: {},
        toolOrderDigest: String(retryDetail.tool_order_digest)
      }
    })).rejects.toMatchObject({ code: 'MODEL_ATTEMPT_CONFLICT' })
    const fallback = await store.prepareAgentAttempt({
      stepId: String(step.step_id), model: 'fallback/model', modelReasoningEffort: 'medium',
      reason: 'fallback', inputDigest: 'sha256:changed', projectionDigest: 'sha256:changed',
      configDigest: 'sha256:new-config', sourceAttemptId: String(retry.attempt_id),
      contextBudgetPlan: { budget_verified: true, decision: 'proceed', available_input_tokens: 80 },
      promptPrefixManifest: [{ segment_type: 'system', digest: 'sha256:prefix-fallback' }],
      providerCache: { status: 'eligible', provider_visible_fingerprint: 'sha256:cache-fallback' }
    })
    expect((fallback.schema_entries as readonly Readonly<Record<string, unknown>>[])
      .map((entry) => entry.id)).toEqual(['deferred_echo', 'capability_search'])
    const detail = store.modelAttemptDetail(String(fallback.attempt_id), true)
    expect(detail).toMatchObject({
      context_revision: initialDetail.context_revision,
      context_high_water: initialDetail.context_high_water,
      input_digest: 'sha256:changed',
      context_projection_digest: 'sha256:changed',
      schema_manifest_digest: initialDetail.schema_manifest_digest,
      context_budget_plan: { budget_verified: true, decision: 'proceed', available_input_tokens: 80 },
      prompt_prefix_manifest: [{ segment_type: 'system', digest: 'sha256:prefix-fallback' }],
      provider_cache: { status: 'eligible', provider_visible_fingerprint: 'sha256:cache-fallback' }
    })
    store.close()
  })

  it('fences Compaction retry and fallback to the current fixed operation input', async () => {
    const { store } = await createStore()
    const task = await store.createTask('Compaction retry')
    const agent = await store.createAgent({
      taskId: String(task.task_id), name: 'Agent', initialPrompt: 'old context',
      defaults: { model: 'test/model', modelReasoningEffort: 'medium', policyPreset: 'Read' },
      definitions: [capabilitySearchSnapshot]
    })
    const enqueued = await store.enqueueMessage({
      agentId: String(agent.agent_id), clientId: 'sha256:client', idempotencyKey: 'compact-retry-1',
      requestDigest: 'sha256:compact-retry-1', text: 'new goal'
    })
    const step = await store.beginStep(String(enqueued.run_id))
    const agentAttempt = await store.prepareAgentAttempt({
      stepId: String(step.step_id), model: 'test/model', modelReasoningEffort: 'medium',
      reason: 'initial', inputDigest: 'sha256:input', projectionDigest: 'sha256:projection',
      configDigest: 'sha256:config'
    })
    await store.startModelAttempt(String(agentAttempt.attempt_id), Number(agentAttempt.revision))
    await store.closeModelStream({
      attemptId: String(agentAttempt.attempt_id), text: 'recent answer', thinking: '', toolParts: []
    })
    const context = store.contextPage(String(agent.agent_id), 'forward')
    const source = store.manualCompactionSource(
      String(agent.agent_id), Number(context.collection_revision), undefined, 1
    )
    const initial = await store.prepareManualCompactionAttempt({
      agentId: String(agent.agent_id), operationId: 'operation:retry-compaction',
      model: 'test/model', modelReasoningEffort: 'medium',
      contextRevision: Number(source.context_revision),
      contextHighWater: Number(source.context_high_water),
      inputDigest: String(source.input_digest),
      projectionDigest: compactionProjectionDigest(source.segments), configDigest: 'sha256:config',
      promptPrefixManifest: [{ digest: 'sha256:prefix', byte_length: 10 }]
    })
    const currentTask = store.taskDetail(String(task.task_id)).task as Readonly<Record<string, unknown>>
    await expect(store.archiveTask(
      String(task.task_id), Number(currentTask.revision), null
    )).rejects.toMatchObject({ code: 'TASK_NOT_ARCHIVABLE' })
    await store.startModelAttempt(String(initial.attempt_id), Number(initial.revision))
    await store.failOperationModelAttempt(
      String(initial.attempt_id), 'MODEL_STREAM_FAILED', 'retry'
    )
    const retry = await store.prepareOperationRetryAttempt({
      sourceAttemptId: String(initial.attempt_id), model: 'malicious/model',
      modelReasoningEffort: 'ultra', reason: 'provider_retry',
      inputDigest: 'sha256:must-be-ignored',
      promptPrefixManifest: [{ digest: 'sha256:must-be-ignored' }],
      providerCache: { status: 'changed' }
    })
    const initialDetail = store.modelAttemptDetail(String(initial.attempt_id), true)
    const retryDetail = store.modelAttemptDetail(String(retry.attempt_id), true)
    expect(retryDetail.summary).toMatchObject({ model_reference: 'test/model', model_reasoning_effort: 'medium' })
    expect(retryDetail).toMatchObject({
      input_digest: initialDetail.input_digest,
      context_projection_digest: initialDetail.context_projection_digest,
      prompt_prefix_manifest: initialDetail.prompt_prefix_manifest,
      provider_cache: initialDetail.provider_cache
    })
    await store.startModelAttempt(String(retry.attempt_id), Number(retry.revision))
    await store.failOperationModelAttempt(
      String(retry.attempt_id), 'MODEL_STREAM_FAILED', 'retry'
    )
    await expect(store.prepareOperationRetryAttempt({
      sourceAttemptId: String(retry.attempt_id), model: 'fallback/model',
      modelReasoningEffort: 'medium', reason: 'fallback',
      inputDigest: 'sha256:fallback-request',
      projectionDigest: String(initialDetail.context_projection_digest),
      promptPrefixManifest: [{ digest: 'sha256:fallback-prefix', byte_length: 12 }],
      providerCache: { status: 'unsupported' },
      preparation: {
        sourceDigest: 'sha256:wrong-compaction-source', profileId: 'fallback', profileVersion: 1,
        profileDigest: 'sha256:fallback-profile', providerRequestDigest: 'sha256:fallback-request',
        preparationDigest: 'sha256:fallback-preparation', metadata: {}
      }
    })).rejects.toMatchObject({ code: 'MODEL_ATTEMPT_CONFLICT' })
    const fallback = await store.prepareOperationRetryAttempt({
      sourceAttemptId: String(retry.attempt_id), model: 'fallback/model',
      modelReasoningEffort: 'medium', reason: 'fallback',
      inputDigest: 'sha256:fallback-request',
      projectionDigest: String(initialDetail.context_projection_digest),
      promptPrefixManifest: [{ digest: 'sha256:fallback-prefix', byte_length: 12 }],
      providerCache: { status: 'unsupported', request_fingerprint: 'sha256:fallback-request' }
    })
    const fallbackDetail = store.modelAttemptDetail(String(fallback.attempt_id), true)
    expect(fallbackDetail.summary).toMatchObject({
      attempt_ordinal: 3,
      reason: 'fallback',
      model_reference: 'fallback/model'
    })
    expect(fallbackDetail).toMatchObject({
      context_revision: initialDetail.context_revision,
      context_high_water: initialDetail.context_high_water,
      input_digest: 'sha256:fallback-request',
      context_projection_digest: initialDetail.context_projection_digest,
      prompt_prefix_manifest: [{ digest: 'sha256:fallback-prefix', byte_length: 12 }],
      provider_cache: { status: 'unsupported', request_fingerprint: 'sha256:fallback-request' }
    })
    await store.startModelAttempt(String(fallback.attempt_id), Number(fallback.revision))
    await store.markAttemptContentStarted(String(fallback.attempt_id))
    await expect(store.failOperationModelAttempt(
      String(fallback.attempt_id), 'MODEL_STREAM_FAILED', 'retry'
    )).rejects.toMatchObject({ code: 'MODEL_ATTEMPT_CONFLICT' })
    await store.failOperationModelAttempt(
      String(fallback.attempt_id), 'MODEL_STREAM_FAILED', 'final'
    )
    await expect(store.prepareOperationRetryAttempt({
      sourceAttemptId: String(fallback.attempt_id), model: 'test/model',
      modelReasoningEffort: 'medium', reason: 'provider_retry'
    })).rejects.toMatchObject({ code: 'MODEL_ATTEMPT_CONFLICT' })
    store.close()
  })

  it('completes Auto Review by Call CAS without persisting a ModelAttempt', async () => {
    const { store } = await createStore()
    const task = await store.createTask('Auto Review retry')
    const agent = await store.createAgent({
      taskId: String(task.task_id), name: 'Agent',
      defaults: { model: 'test/model', modelReasoningEffort: 'medium', policyPreset: 'Read' },
      definitions: [capabilitySearchSnapshot, echoSnapshot]
    })
    const enqueued = await store.enqueueMessage({
      agentId: String(agent.agent_id), clientId: 'sha256:client', idempotencyKey: 'review-retry-1',
      requestDigest: 'sha256:review-retry-1', text: 'review this call'
    })
    const step = await store.beginStep(String(enqueued.run_id))
    const attempt = await store.prepareAgentAttempt({
      stepId: String(step.step_id), model: 'test/model', modelReasoningEffort: 'medium',
      reason: 'initial', inputDigest: 'sha256:input', projectionDigest: 'sha256:projection',
      configDigest: 'sha256:config'
    })
    await store.startModelAttempt(String(attempt.attempt_id), Number(attempt.revision))
    const attemptCount = store.database.prepare('SELECT count(*) FROM model_attempts').pluck().get() as number
    const call = await store.createStreamCall({
      attemptId: String(attempt.attempt_id), providerCallId: 'provider-review-retry', toolOrdinal: 1,
      requestedCapability: 'system_echo', capabilityId: 'system_echo',
      definitionDigest: echoSnapshot.definitionDigest, arguments: { text: 'hello' },
      policyValue: 'auto_approve', effectScope: 'read_only',
      concurrency: { safe: true, claims: [{ key: 'global:echo', access: 'read' }], reason: 'read' },
      initialState: 'WAITING_REVIEW', errorCode: null
    })
    expect(call).toMatchObject({ state: 'WAITING_REVIEW', auto_review_passed: null, revision: 0 })
    expect(store.database.prepare('SELECT count(*) FROM model_attempts').pluck().get()).toBe(attemptCount)
    const approved = await store.completeAutoReviewPolicy(String(call.call_id), 0, true)
    expect(approved).toMatchObject({ state: 'QUEUED', auto_review_passed: true, revision: 1 })
    await expect(store.completeAutoReviewPolicy(String(call.call_id), 0, false))
      .rejects.toMatchObject({ code: 'CALL_STATE_CONFLICT' })

    const rejected = await store.createStreamCall({
      attemptId: String(attempt.attempt_id), providerCallId: 'provider-review-reject', toolOrdinal: 2,
      requestedCapability: 'system_echo', capabilityId: 'system_echo',
      definitionDigest: echoSnapshot.definitionDigest, arguments: { text: 'reject' },
      policyValue: 'auto_approve', effectScope: 'read_only',
      concurrency: { safe: true, claims: [{ key: 'global:reject', access: 'read' }], reason: 'read' },
      initialState: 'WAITING_REVIEW', errorCode: null
    })
    const escalated = await store.completeAutoReviewPolicy(String(rejected.call_id), 0, false)
    expect(escalated).toMatchObject({ state: 'WAITING_USER', auto_review_passed: false, revision: 1 })
    const manuallyApproved = await store.decideCall(String(rejected.call_id), 1, 'approve')
    expect(manuallyApproved.call).toMatchObject({ state: 'QUEUED', auto_review_passed: false, revision: 2 })
    store.close()
  })

  it('enforces format 2 ModelAttempt metadata, reason ownership, and safe integer bounds', async () => {
    const { store } = await createStore()
    const task = await store.createTask('Attempt constraints')
    const agent = await store.createAgent({
      taskId: String(task.task_id), name: 'Agent',
      defaults: { model: 'test/model', modelReasoningEffort: 'medium', policyPreset: 'Read' },
      definitions: [capabilitySearchSnapshot]
    })
    const source = store.compactForkSource(String(agent.agent_id), 1024)
    const attempt = await store.prepareManualCompactionAttempt({
      agentId: String(agent.agent_id), operationId: 'operation:constraints',
      model: 'test/model', modelReasoningEffort: 'medium',
      contextRevision: Number(source.context_revision), contextHighWater: Number(source.context_high_water),
      inputDigest: String(source.input_digest),
      projectionDigest: compactionProjectionDigest(source.segments), configDigest: 'sha256:config'
    })
    const row = store.database.prepare(`
      SELECT preparation_metadata_version, source_digest, profile_id, profile_digest,
        provider_request_digest, preparation_digest, preparation_metadata_json, provider_cache_json
      FROM model_attempts WHERE attempt_id = ?
    `).get(attempt.attempt_id) as Readonly<Record<string, unknown>>
    expect(row).toMatchObject({ preparation_metadata_version: 2, profile_id: 'store-contract-test' })
    for (const key of ['source_digest', 'profile_digest', 'provider_request_digest',
      'preparation_digest', 'preparation_metadata_json', 'provider_cache_json']) {
      expect(row[key]).toEqual(expect.any(String))
    }
    expect(() => store.database.prepare(
      "UPDATE model_attempts SET provider_cache_json = NULL WHERE attempt_id = ?"
    ).run(attempt.attempt_id)).toThrow()
    expect(() => store.database.prepare(
      "UPDATE model_attempts SET reason = 'reactive_compaction' WHERE attempt_id = ?"
    ).run(attempt.attempt_id)).toThrow()
    expect(() => store.database.prepare(
      'UPDATE model_attempts SET operation_purpose = NULL WHERE attempt_id = ?'
    ).run(attempt.attempt_id)).toThrow()
    expect(() => store.database.prepare(
      'UPDATE model_attempts SET revision = 9007199254740992 WHERE attempt_id = ?'
    ).run(attempt.attempt_id)).toThrow()
    store.close()
  })

  it('marks a pending Auto Review false during Recovery', async () => {
    const { store } = await createStore()
    const task = await store.createTask('Recover Auto Review')
    const agent = await store.createAgent({
      taskId: String(task.task_id), name: 'Agent',
      defaults: { model: 'test/model', modelReasoningEffort: 'medium', policyPreset: 'Read' },
      definitions: [capabilitySearchSnapshot, echoSnapshot]
    })
    const enqueued = await store.enqueueMessage({
      agentId: String(agent.agent_id), clientId: 'sha256:client', idempotencyKey: 'recover-review-1',
      requestDigest: 'sha256:recover-review-1', text: 'review this call'
    })
    const step = await store.beginStep(String(enqueued.run_id))
    const attempt = await store.prepareAgentAttempt({
      stepId: String(step.step_id), model: 'test/model', modelReasoningEffort: 'medium',
      reason: 'initial', inputDigest: 'sha256:input', projectionDigest: 'sha256:projection',
      configDigest: 'sha256:config'
    })
    await store.startModelAttempt(String(attempt.attempt_id), Number(attempt.revision))
    const call = await store.createStreamCall({
      attemptId: String(attempt.attempt_id), providerCallId: 'provider-recover-review', toolOrdinal: 1,
      requestedCapability: 'system_echo', capabilityId: 'system_echo',
      definitionDigest: echoSnapshot.definitionDigest, arguments: { text: 'review' },
      policyValue: 'auto_approve', effectScope: 'read_only',
      concurrency: { safe: true, claims: [{ key: 'global:recover-review', access: 'read' }], reason: 'read' },
      initialState: 'WAITING_REVIEW', errorCode: null
    })

    await store.recoverRuntime()

    expect(store.callDetail(String(call.call_id)).summary).toMatchObject({
      state: 'COMPLETED', outcome: 'cancelled', auto_review_passed: false,
      error_code: 'RECOVERY_INCOMPLETE'
    })
    store.close()
  })

  it('admits Automatic Compaction from the current preflight estimate and preserves retry work on failure', async () => {
    const { store } = await createStore()
    const task = await store.createTask('Automatic Compaction')
    const agent = await store.createAgent({
      taskId: String(task.task_id), name: 'Agent', initialPrompt: 'old context',
      defaults: { model: 'test/model', modelReasoningEffort: 'medium', policyPreset: 'Read' },
      definitions: [capabilitySearchSnapshot]
    })
    const first = await store.enqueueMessage({
      agentId: String(agent.agent_id), clientId: 'sha256:client', idempotencyKey: 'automatic-1',
      requestDigest: 'sha256:automatic-1', text: 'first'
    })
    const step = await store.beginStep(String(first.run_id))
    const attempt = await store.prepareAgentAttempt({
      stepId: String(step.step_id), model: 'test/model', modelReasoningEffort: 'medium',
      reason: 'initial', inputDigest: 'sha256:input', projectionDigest: 'sha256:projection',
      configDigest: 'sha256:config'
    })
    await store.startModelAttempt(String(attempt.attempt_id), Number(attempt.revision))
    await store.enqueueMessage({
      agentId: String(agent.agent_id), clientId: 'sha256:client', idempotencyKey: 'automatic-2',
      requestDigest: 'sha256:automatic-2', text: 'pending retry work'
    })
    await store.closeModelStream({
      attemptId: String(attempt.attempt_id), text: 'answer', thinking: '', toolParts: [],
      usage: { inputTokens: 90, outputTokens: 5, contextWindowTokens: 100 }
    })
    const source = store.automaticCompactionSource(
      String(agent.agent_id),
      String(first.run_id),
      1,
      {
        configDigest: 'sha256:config',
        registryDigest: 'sha256:registry',
        settings: {
          ...defaultContextBuildSettings(),
          contextWindowTokens: 100,
          inputThresholdTokens: 1,
          outputReserveTokens: 1,
          safetyMarginTokens: 1
        }
      }
    )
    expect(source).toMatchObject({ eligible: true, changed: true, budget_decision: 'compact' })
    const operationId = 'operation:automatic-test'
    const compactionAttempt = await store.prepareManualCompactionAttempt({
      agentId: String(agent.agent_id), operationId, model: 'test/model', modelReasoningEffort: 'medium',
      contextRevision: Number(source.context_revision), contextHighWater: Number(source.context_high_water),
      inputDigest: String(source.input_digest),
      projectionDigest: compactionProjectionDigest(source.segments), configDigest: 'sha256:config',
      purpose: 'automatic', runId: String(first.run_id)
    })
    await store.startModelAttempt(String(compactionAttempt.attempt_id), Number(compactionAttempt.revision))
    await store.failAutomaticCompaction(String(first.run_id), String(compactionAttempt.attempt_id))
    const failed = store.runsPage(String(agent.agent_id)).items[0] as Readonly<Record<string, unknown>>
    expect(failed).toMatchObject({ status: 'FAILED', error_code: 'COMPACTION_FAILED' })
    expect(store.snapshot(100).pending_messages).toHaveLength(1)
    await expect(store.retryRun(String(agent.agent_id), String(first.run_id), Number(failed.revision)))
      .resolves.toMatchObject({ status: 'READY', retry_of_run_id: first.run_id })
    store.close()
  })

  it('recovers interrupted Automatic Compaction into explicit Run retry only', async () => {
    for (const attemptState of ['PREPARED', 'STREAMING'] as const) {
      const created = await createStore()
      const task = await created.store.createTask(`Recover ${attemptState}`)
      const agent = await created.store.createAgent({
        taskId: String(task.task_id), name: 'Agent', initialPrompt: 'old context',
        defaults: { model: 'test/model', modelReasoningEffort: 'medium', policyPreset: 'Read' },
        definitions: [capabilitySearchSnapshot]
      })
      const first = await created.store.enqueueMessage({
        agentId: String(agent.agent_id), clientId: 'sha256:client',
        idempotencyKey: `recover-${attemptState}-1`, requestDigest: `sha256:recover-${attemptState}-1`,
        text: 'first'
      })
      const step = await created.store.beginStep(String(first.run_id))
      const agentAttempt = await created.store.prepareAgentAttempt({
        stepId: String(step.step_id), model: 'test/model', modelReasoningEffort: 'medium',
        reason: 'initial', inputDigest: 'sha256:input', projectionDigest: 'sha256:projection',
        configDigest: 'sha256:config'
      })
      await created.store.startModelAttempt(String(agentAttempt.attempt_id), Number(agentAttempt.revision))
      await created.store.enqueueMessage({
        agentId: String(agent.agent_id), clientId: 'sha256:client',
        idempotencyKey: `recover-${attemptState}-2`, requestDigest: `sha256:recover-${attemptState}-2`,
        text: 'must wait for explicit retry'
      })
      await created.store.closeModelStream({
        attemptId: String(agentAttempt.attempt_id), text: 'answer', thinking: '', toolParts: [],
        usage: { inputTokens: 90, outputTokens: 5, contextWindowTokens: 100 }
      })
      const source = created.store.automaticCompactionSource(
        String(agent.agent_id), String(first.run_id), 1
      )
      const compaction = await created.store.prepareManualCompactionAttempt({
        agentId: String(agent.agent_id), operationId: `operation:recover-${attemptState}`,
        model: 'test/model', modelReasoningEffort: 'medium',
        contextRevision: Number(source.context_revision),
        contextHighWater: Number(source.context_high_water),
        inputDigest: String(source.input_digest),
        projectionDigest: compactionProjectionDigest(source.segments), configDigest: 'sha256:config',
        purpose: 'automatic', runId: String(first.run_id)
      })
      if (attemptState === 'STREAMING') {
        await created.store.startModelAttempt(String(compaction.attempt_id), Number(compaction.revision))
      }
      created.store.close()

      const events = new EventBus({ configDigest: 'c', pairDigest: 'p', runtimeContractDigest: 'r' }, {
        heartbeatIntervalMs: 15000, maxBufferedEvents: 100, maxBufferedBytes: 65536
      })
      const recovered = new LensStore(
        openDatabase(resolve('.'), join(created.path, 'lens.db')),
        events
      )
      await recovered.recoverRuntime()
      const failed = recovered.runsPage(String(agent.agent_id)).items[0] as Readonly<Record<string, unknown>>
      expect(failed).toMatchObject({ status: 'FAILED', error_code: 'COMPACTION_FAILED' })
      expect(recovered.modelAttemptDetail(String(compaction.attempt_id), false))
        .toMatchObject({ status: 'INTERRUPTED', error_code: 'RECOVERY_INCOMPLETE' })
      expect(recovered.readyRunForAgent(String(agent.agent_id))).toBeNull()
      expect(recovered.snapshot(100).pending_messages).toHaveLength(1)
      await expect(recovered.retryRun(
        String(agent.agent_id), String(first.run_id), Number(failed.revision)
      )).resolves.toMatchObject({ status: 'READY', retry_of_run_id: first.run_id })
      recovered.close()
    }
  })

  it('commits Reactive Compaction and its once-per-Step marker atomically', async () => {
    const { store } = await createStore()
    const task = await store.createTask('Reactive Compaction')
    const agent = await store.createAgent({
      taskId: String(task.task_id), name: 'Agent', initialPrompt: 'old context',
      defaults: { model: 'test/model', modelReasoningEffort: 'medium', policyPreset: 'Read' },
      definitions: [capabilitySearchSnapshot]
    })
    const enqueued = await store.enqueueMessage({
      agentId: String(agent.agent_id), clientId: 'sha256:client', idempotencyKey: 'reactive-1',
      requestDigest: 'sha256:reactive-1', text: 'current goal'
    })
    const step = await store.beginStep(String(enqueued.run_id))
    const initial = await store.prepareAgentAttempt({
      stepId: String(step.step_id), model: 'test/model', modelReasoningEffort: 'medium',
      reason: 'initial', inputDigest: 'sha256:input', projectionDigest: 'sha256:projection',
      configDigest: 'sha256:config'
    })
    await store.startModelAttempt(String(initial.attempt_id), Number(initial.revision))
    await store.failAgentAttemptForRetry(String(initial.attempt_id), 'MODEL_CONTEXT_LIMIT')
    const source = store.reactiveCompactionSource(
      String(agent.agent_id), String(enqueued.run_id), String(step.step_id), 1
    )
    expect(source.changed).toBe(true)
    const operationId = 'operation:reactive-test'
    const compaction = await store.prepareManualCompactionAttempt({
      agentId: String(agent.agent_id), operationId, model: 'test/model', modelReasoningEffort: 'medium',
      contextRevision: Number(source.context_revision), contextHighWater: Number(source.context_high_water),
      inputDigest: String(source.input_digest),
      projectionDigest: compactionProjectionDigest(source.segments), configDigest: 'sha256:config',
      purpose: 'reactive', runId: String(enqueued.run_id), stepId: String(step.step_id)
    })
    await store.startModelAttempt(String(compaction.attempt_id), Number(compaction.revision))
    await store.completeCompactionAttempt(String(compaction.attempt_id), 'summary')
    await store.commitManualCompaction({
      agentId: String(agent.agent_id), attemptId: String(compaction.attempt_id), operationId,
      pivotTurnGroupId: String(source.pivot_turn_group_id),
      sourceContextRevision: Number(source.context_revision),
      sourceContextHighWater: Number(source.context_high_water),
      purpose: 'reactive', runId: String(enqueued.run_id), stepId: String(step.step_id)
    })
    expect(store.stepsPage(String(enqueued.run_id)).items[0]).toMatchObject({
      status: 'MODEL_STREAMING', reactive_compaction_attempted: true
    })
    await expect(store.prepareAgentAttempt({
      stepId: String(step.step_id), model: 'test/model', modelReasoningEffort: 'medium',
      reason: 'reactive_compaction', inputDigest: 'sha256:reactive-input',
      projectionDigest: 'sha256:reactive-projection', configDigest: 'sha256:config'
    })).resolves.toMatchObject({ reason: 'reactive_compaction', attempt_ordinal: 2 })
    await expect(Promise.resolve().then(() => store.reactiveCompactionSource(
      String(agent.agent_id), String(enqueued.run_id), String(step.step_id), 1
    ))).rejects.toMatchObject({ code: 'MODEL_ATTEMPT_CONFLICT' })
    store.close()
  })

  it('bounds CurrentGoalView excerpts on UTF-8 code point boundaries', async () => {
    const { store } = await createStore()
    const task = await store.createTask('Goal budget')
    const agent = await store.createAgent({
      taskId: String(task.task_id), name: 'Agent',
      defaults: { model: 'test/model', modelReasoningEffort: 'medium', policyPreset: 'Read' },
      definitions: [capabilitySearchSnapshot]
    })
    const enqueued = await store.enqueueMessage({
      agentId: String(agent.agent_id), clientId: 'sha256:client', idempotencyKey: 'goal-budget-1',
      requestDigest: 'sha256:goal-budget-1', text: 'start🙂middle🙂finish'
    })
    const step = await store.beginStep(String(enqueued.run_id))
    const view = store.currentGoalView(String(step.step_id), 12)
    expect(view).toMatchObject({ truncated: true })
    const excerpt = view.excerpt as Readonly<Record<string, unknown>>
    expect(`${String(excerpt.head)}${String(excerpt.tail)}`).not.toContain('\uFFFD')
    expect(Number(excerpt.omitted_body_bytes)).toBeGreaterThan(0)
    store.close()
  })

  it('creates Compact Fork Subagents from a Compactor summary without changing Parent Context', async () => {
    const { store } = await createStore()
    const task = await store.createTask('Compact Fork')
    const parent = await store.createAgent({
      taskId: String(task.task_id), name: 'Parent', initialPrompt: 'old parent context',
      defaults: { model: 'test/model', modelReasoningEffort: 'medium', policyPreset: 'Read' },
      definitions: [capabilitySearchSnapshot]
    })
    const enqueued = await store.enqueueMessage({
      agentId: String(parent.agent_id), clientId: 'sha256:client', idempotencyKey: 'compact-fork-1',
      requestDigest: 'sha256:compact-fork-1', text: 'parent goal'
    })
    const step = await store.beginStep(String(enqueued.run_id))
    const agentAttempt = await store.prepareAgentAttempt({
      stepId: String(step.step_id), model: 'test/model', modelReasoningEffort: 'medium',
      reason: 'initial', inputDigest: 'sha256:input', projectionDigest: 'sha256:projection',
      configDigest: 'sha256:config'
    })
    await store.startModelAttempt(String(agentAttempt.attempt_id), Number(agentAttempt.revision))
    await store.closeModelStream({
      attemptId: String(agentAttempt.attempt_id), text: 'recent answer', thinking: '', toolParts: []
    })
    const parentBefore = store.contextPage(String(parent.agent_id), 'forward')
    const source = store.compactForkSource(String(parent.agent_id), 1)
    expect(source.changed).toBe(true)
    const operationId = 'operation:compact-fork-test'
    const compaction = await store.prepareManualCompactionAttempt({
      agentId: String(parent.agent_id), operationId, model: 'test/model', modelReasoningEffort: 'medium',
      contextRevision: Number(source.context_revision), contextHighWater: Number(source.context_high_water),
      inputDigest: String(source.input_digest),
      projectionDigest: compactionProjectionDigest(source.segments),
      configDigest: 'sha256:config', purpose: 'fork'
    })
    await store.startModelAttempt(String(compaction.attempt_id), Number(compaction.revision))
    await store.completeCompactionAttempt(String(compaction.attempt_id), 'compact parent summary')
    const created = await store.createSubagent({
      parentAgentId: String(parent.agent_id), name: 'Compact Child', forkContext: 'compact',
      compactFork: {
        attemptId: String(compaction.attempt_id), operationId,
        pivotTurnGroupId: String(source.pivot_turn_group_id),
        sourceContextRevision: Number(source.context_revision),
        sourceContextHighWater: Number(source.context_high_water)
      }
    })
    const child = created.agent as Readonly<Record<string, unknown>>
    expect(child).toMatchObject({ parent_agent_id: parent.agent_id, is_subagent: true })
    expect(store.contextBuildSource(String(child.agent_id)).messages.map((message) => message.text)).toEqual([
      'compact parent summary', 'recent answer'
    ])
    expect(store.contextPage(String(parent.agent_id), 'forward')).toEqual(parentBefore)
    store.close()
  })

  it('finalizes confirmed-abort Attempts and Calls, then creates a fresh READY Run for pending work', async () => {
    const { store } = await createStore()
    const task = await store.createTask('Shutdown finalize')
    const agent = await store.createAgent({
      taskId: String(task.task_id), name: 'Agent',
      defaults: { model: 'test/model', modelReasoningEffort: 'medium', policyPreset: 'Read' },
      definitions: [capabilitySearchSnapshot, echoSnapshot]
    })
    const enqueued = await store.enqueueMessage({
      agentId: String(agent.agent_id), clientId: 'sha256:client', idempotencyKey: 'finalize-1',
      requestDigest: 'sha256:finalize-1', text: 'first'
    })
    const step = await store.beginStep(String(enqueued.run_id))
    const attempt = await store.prepareAgentAttempt({
      stepId: String(step.step_id), model: 'test/model', modelReasoningEffort: 'medium',
      reason: 'initial', inputDigest: 'sha256:input', projectionDigest: 'sha256:projection',
      configDigest: 'sha256:config'
    })
    await store.startModelAttempt(String(attempt.attempt_id), Number(attempt.revision))
    await store.persistPartialModelOutput(String(attempt.attempt_id), 'partial answer', 'partial thinking')
    await store.persistPartialModelOutput(String(attempt.attempt_id), 'second write is ignored', '')
    const call = await store.createStreamCall({
      attemptId: String(attempt.attempt_id), providerCallId: 'provider-shutdown', toolOrdinal: 1,
      requestedCapability: 'system_echo', capabilityId: 'system_echo',
      definitionDigest: echoSnapshot.definitionDigest, arguments: { text: 'wait' },
      policyValue: 'auto_approve', effectScope: 'read_only',
      concurrency: { safe: true, claims: [{ key: 'global:echo', access: 'read' }], reason: 'read' },
      initialState: 'WAITING_REVIEW', errorCode: null
    })
    await store.enqueueMessage({
      agentId: String(agent.agent_id), clientId: 'sha256:client', idempotencyKey: 'finalize-2',
      requestDigest: 'sha256:finalize-2', text: 'second'
    })
    const finalized = await store.finalizeShutdown({})
    expect(finalized).toMatchObject({
      cancelledAttempts: 1, cancelledCalls: 1, cancelledSteps: 1, cancelledRuns: 1,
      preservedAttempts: 0, preservedCalls: 0, preservedSteps: 0, preservedRuns: 0
    })
    const attemptRow = store.modelAttemptDetail(String(attempt.attempt_id), false) as Readonly<Record<string, unknown>>
    expect(attemptRow).toMatchObject({ status: 'CANCELLED', error_code: 'SHUTDOWN_CANCELLED' })
    const attemptDbRow = store.database.prepare('SELECT output_json FROM model_attempts WHERE attempt_id = ?')
      .get(String(attempt.attempt_id)) as Readonly<Record<string, unknown>>
    const output = JSON.parse(String(attemptDbRow.output_json)) as Readonly<Record<string, unknown>>
    expect(output).toMatchObject({ text: 'partial answer', thinking: 'partial thinking', incomplete: true })
    expect(store.callDetail(String(call.call_id)).summary).toMatchObject({
      state: 'COMPLETED', outcome: 'cancelled', auto_review_passed: false
    })
    const resultId = store.callDetail(String(call.call_id)).result_id as string
    expect(store.resultDocument(resultId)).toMatchObject({ outcome: 'cancelled' })
    const stepRow = store.database.prepare('SELECT * FROM steps WHERE step_id = ?')
      .get(String(step.step_id)) as Readonly<Record<string, unknown>>
    expect(stepRow.status).toBe('CANCELLED')
    expect(stepRow.stream_closed).toBe(1)
    const runs = store.runsPage(String(agent.agent_id)).items as Readonly<Record<string, unknown>>[]
    expect(runs[0]).toMatchObject({ status: 'CANCELLED', error_code: 'SHUTDOWN_CANCELLED' })
    expect(runs[1]).toMatchObject({ status: 'READY' })
    const context = store.contextPage(String(agent.agent_id), 'forward').items
    const ledger = context[context.length - 1] as Readonly<Record<string, unknown>>
    expect(ledger.kind).toBe('message')
    const ledgerMessage = store.database.prepare('SELECT * FROM messages WHERE message_id = ?')
      .get(String(ledger.source_id)) as Readonly<Record<string, unknown>>
    expect(JSON.parse(String(ledgerMessage.structured_json))).toMatchObject({
      type: 'side_effect_ledger', termination_kind: 'cancelled'
    })
    store.close()
  })

  it('persists a visible incomplete Assistant Message for a confirmed abort without Calls', async () => {
    const { store } = await createStore()
    const task = await store.createTask('Shutdown partial')
    const agent = await store.createAgent({
      taskId: String(task.task_id), name: 'Agent',
      defaults: { model: 'test/model', modelReasoningEffort: 'medium', policyPreset: 'Read' },
      definitions: [capabilitySearchSnapshot]
    })
    const enqueued = await store.enqueueMessage({
      agentId: String(agent.agent_id), clientId: 'sha256:client', idempotencyKey: 'partial-1',
      requestDigest: 'sha256:partial-1', text: 'start'
    })
    const step = await store.beginStep(String(enqueued.run_id))
    const attempt = await store.prepareAgentAttempt({
      stepId: String(step.step_id), model: 'test/model', modelReasoningEffort: 'medium',
      reason: 'initial', inputDigest: 'sha256:input', projectionDigest: 'sha256:projection',
      configDigest: 'sha256:config'
    })
    await store.startModelAttempt(String(attempt.attempt_id), Number(attempt.revision))
    await store.persistPartialModelOutput(String(attempt.attempt_id), 'half an answer', '')
    await store.finalizeShutdown({})
    const context = store.contextPage(String(agent.agent_id), 'forward').items
    const partial = context[context.length - 1] as Readonly<Record<string, unknown>>
    expect(partial.kind).toBe('message')
    const message = store.database.prepare('SELECT * FROM messages WHERE message_id = ?')
      .get(String(partial.source_id)) as Readonly<Record<string, unknown>>
    expect(message.body_text).toBe('half an answer')
    expect(JSON.parse(String(message.structured_json))).toMatchObject({ incomplete: true })
    const group = store.database.prepare(`
      SELECT tg.state, tg.kind, count(ci.context_item_id) AS item_count
      FROM context_turn_groups tg
      JOIN context_items ci ON ci.turn_group_id = tg.turn_group_id
      WHERE tg.turn_group_id = (SELECT turn_group_id FROM context_items WHERE context_item_id = ?)
      GROUP BY tg.turn_group_id
    `).get(String(partial.context_item_id)) as Readonly<Record<string, unknown>>
    expect(group).toMatchObject({ state: 'COMPLETE', kind: 'singleton', item_count: 1 })
    store.close()
  })

  it('preserves unconfirmed Attempts and Calls for next-startup Recovery', async () => {
    const { store } = await createStore()
    const task = await store.createTask('Shutdown preserve')
    const agent = await store.createAgent({
      taskId: String(task.task_id), name: 'Agent',
      defaults: { model: 'test/model', modelReasoningEffort: 'medium', policyPreset: 'Read' },
      definitions: [capabilitySearchSnapshot, echoSnapshot]
    })
    const enqueued = await store.enqueueMessage({
      agentId: String(agent.agent_id), clientId: 'sha256:client', idempotencyKey: 'preserve-1',
      requestDigest: 'sha256:preserve-1', text: 'start'
    })
    const step = await store.beginStep(String(enqueued.run_id))
    const attempt = await store.prepareAgentAttempt({
      stepId: String(step.step_id), model: 'test/model', modelReasoningEffort: 'medium',
      reason: 'initial', inputDigest: 'sha256:input', projectionDigest: 'sha256:projection',
      configDigest: 'sha256:config'
    })
    await store.startModelAttempt(String(attempt.attempt_id), Number(attempt.revision))
    const call = await store.createStreamCall({
      attemptId: String(attempt.attempt_id), providerCallId: 'provider-executing', toolOrdinal: 1,
      requestedCapability: 'system_echo', capabilityId: 'system_echo',
      definitionDigest: echoSnapshot.definitionDigest, arguments: { text: 'run' },
      policyValue: 'read_only', effectScope: 'read_only',
      concurrency: { safe: true, claims: [{ key: 'global:echo', access: 'read' }], reason: 'read' },
      initialState: 'QUEUED', errorCode: null
    })
    await store.startCall(String(call.call_id), Number(call.revision))
    const finalized = await store.finalizeShutdown({
      unconfirmedAttemptIds: [String(attempt.attempt_id)],
      unconfirmedCallIds: [String(call.call_id)]
    })
    expect(finalized).toMatchObject({
      cancelledAttempts: 0, cancelledCalls: 0, cancelledSteps: 0, cancelledRuns: 0,
      preservedAttempts: 1, preservedCalls: 1, preservedSteps: 1, preservedRuns: 1
    })
    expect(store.modelAttemptDetail(String(attempt.attempt_id), false)).toMatchObject({ status: 'STREAMING' })
    expect(store.callDetail(String(call.call_id)).summary).toMatchObject({ state: 'EXECUTING' })
    const stepRow = store.database.prepare('SELECT * FROM steps WHERE step_id = ?')
      .get(String(step.step_id)) as Readonly<Record<string, unknown>>
    expect(stepRow.status).toBe('MODEL_STREAMING')
    expect(store.runsPage(String(agent.agent_id)).items[0]).toMatchObject({ status: 'RUNNING' })
    store.close()
  })

  it('cancels an unconfirmed PREPARED Agent Attempt and its owners during shutdown', async () => {
    const { store } = await createStore()
    const task = await store.createTask('Shutdown prepared agent')
    const agent = await store.createAgent({
      taskId: String(task.task_id), name: 'Agent',
      defaults: { model: 'test/model', modelReasoningEffort: 'medium', policyPreset: 'Read' },
      definitions: [capabilitySearchSnapshot]
    })
    const enqueued = await store.enqueueMessage({
      agentId: String(agent.agent_id), clientId: 'sha256:client', idempotencyKey: 'prepared-agent-1',
      requestDigest: 'sha256:prepared-agent-1', text: 'start'
    })
    const step = await store.beginStep(String(enqueued.run_id))
    const attempt = await store.prepareAgentAttempt({
      stepId: String(step.step_id), model: 'test/model', modelReasoningEffort: 'medium',
      reason: 'initial', inputDigest: 'sha256:input', projectionDigest: 'sha256:projection',
      configDigest: 'sha256:config'
    })

    const finalized = await store.finalizeShutdown({
      unconfirmedAttemptIds: [String(attempt.attempt_id)]
    })

    expect(finalized).toMatchObject({
      cancelledAttempts: 1, cancelledSteps: 1, cancelledRuns: 1,
      preservedAttempts: 0, preservedSteps: 0, preservedRuns: 0
    })
    expect(store.modelAttemptDetail(String(attempt.attempt_id), false)).toMatchObject({
      status: 'CANCELLED', error_code: 'SHUTDOWN_CANCELLED'
    })
    expect(store.runsPage(String(agent.agent_id)).items[0]).toMatchObject({
      status: 'CANCELLED', error_code: 'SHUTDOWN_CANCELLED'
    })
    store.close()
  })

  it('hands preserved unconfirmed objects to Recovery on the next startup', async () => {
    const created = await createStore()
    const task = await created.store.createTask('Shutdown then recover')
    const agent = await created.store.createAgent({
      taskId: String(task.task_id), name: 'Agent',
      defaults: { model: 'test/model', modelReasoningEffort: 'medium', policyPreset: 'Read' },
      definitions: [capabilitySearchSnapshot, echoSnapshot]
    })
    const enqueued = await created.store.enqueueMessage({
      agentId: String(agent.agent_id), clientId: 'sha256:client', idempotencyKey: 'recover-after-shutdown-1',
      requestDigest: 'sha256:recover-after-shutdown-1', text: 'start'
    })
    const step = await created.store.beginStep(String(enqueued.run_id))
    const attempt = await created.store.prepareAgentAttempt({
      stepId: String(step.step_id), model: 'test/model', modelReasoningEffort: 'medium',
      reason: 'initial', inputDigest: 'sha256:input', projectionDigest: 'sha256:projection',
      configDigest: 'sha256:config'
    })
    await created.store.startModelAttempt(String(attempt.attempt_id), Number(attempt.revision))
    const call = await created.store.createStreamCall({
      attemptId: String(attempt.attempt_id), providerCallId: 'provider-recover', toolOrdinal: 1,
      requestedCapability: 'system_echo', capabilityId: 'system_echo',
      definitionDigest: echoSnapshot.definitionDigest, arguments: { text: 'run' },
      policyValue: 'read_only', effectScope: 'read_only',
      concurrency: { safe: true, claims: [{ key: 'global:echo', access: 'read' }], reason: 'read' },
      initialState: 'QUEUED', errorCode: null
    })
    await created.store.startCall(String(call.call_id), Number(call.revision))
    await created.store.finalizeShutdown({
      unconfirmedAttemptIds: [String(attempt.attempt_id)],
      unconfirmedCallIds: [String(call.call_id)]
    })
    created.store.close()

    const events = new EventBus({ configDigest: 'c', pairDigest: 'p', runtimeContractDigest: 'r' }, {
      heartbeatIntervalMs: 15000, maxBufferedEvents: 100, maxBufferedBytes: 65536
    })
    const recovered = new LensStore(
      openDatabase(resolve('.'), join(created.path, 'lens.db')),
      events
    )
    const result = await recovered.recoverRuntime()
    expect(result).toMatchObject({ interruptedAttempts: 1, interruptedCalls: 1 })
    expect(recovered.modelAttemptDetail(String(attempt.attempt_id), false)).toMatchObject({
      status: 'INTERRUPTED', error_code: 'RECOVERY_INCOMPLETE'
    })
    expect(recovered.callDetail(String(call.call_id)).summary).toMatchObject({
      state: 'COMPLETED', outcome: 'interrupted', outcome_unknown: true, error_code: 'OUTCOME_UNKNOWN'
    })
    const stepRow = recovered.database.prepare('SELECT * FROM steps WHERE step_id = ?')
      .get(String(step.step_id)) as Readonly<Record<string, unknown>>
    expect(stepRow.status).toBe('INTERRUPTED')
    expect(recovered.runsPage(String(agent.agent_id)).items[0]).toMatchObject({
      status: 'INTERRUPTED', error_code: 'RECOVERY_INCOMPLETE'
    })
    recovered.close()
  })

  it('cancels an unconfirmed PREPARED Automatic Compaction and fails its owner Run', async () => {
    const { store } = await createStore()
    const task = await store.createTask('Shutdown compaction')
    const agent = await store.createAgent({
      taskId: String(task.task_id), name: 'Agent',
      defaults: { model: 'test/model', modelReasoningEffort: 'medium', policyPreset: 'Read' },
      definitions: [capabilitySearchSnapshot]
    })
    const enqueued = await store.enqueueMessage({
      agentId: String(agent.agent_id), clientId: 'sha256:client', idempotencyKey: 'compact-shutdown-1',
      requestDigest: 'sha256:compact-shutdown-1', text: 'pending'
    })
    await store.enqueueMessage({
      agentId: String(agent.agent_id), clientId: 'sha256:client', idempotencyKey: 'compact-shutdown-2',
      requestDigest: 'sha256:compact-shutdown-2', text: 'also pending'
    })
    const source = store.compactForkSource(String(agent.agent_id), 1024)
    const compaction = await store.prepareManualCompactionAttempt({
      agentId: String(agent.agent_id), operationId: 'operation:auto-shutdown',
      model: 'test/model', modelReasoningEffort: 'medium',
      contextRevision: Number(source.context_revision), contextHighWater: Number(source.context_high_water),
      inputDigest: String(source.input_digest),
      projectionDigest: compactionProjectionDigest(source.segments), configDigest: 'sha256:config',
      purpose: 'automatic', runId: String(enqueued.run_id)
    })
    const finalized = await store.finalizeShutdown({
      unconfirmedAttemptIds: [String(compaction.attempt_id)]
    })
    expect(finalized).toMatchObject({
      cancelledAttempts: 1, failedCompactionRuns: 1, preservedRuns: 0
    })
    expect(store.modelAttemptDetail(String(compaction.attempt_id), false)).toMatchObject({
      status: 'CANCELLED', error_code: 'SHUTDOWN_CANCELLED'
    })
    expect(store.runsPage(String(agent.agent_id)).items[0]).toMatchObject({
      status: 'FAILED', error_code: 'COMPACTION_FAILED'
    })
    expect(store.readyRunForAgent(String(agent.agent_id))).toBeNull()
    expect(store.snapshot(100).pending_messages).toHaveLength(2)
    store.close()
  })

  it('rejects Task purge while an Artifact write for the Task is still pending', async () => {
    const path = await mkdtemp(join(tmpdir(), 'lens-store-'))
    temporary.push(path)
    const events = new EventBus({ configDigest: 'c', pairDigest: 'p', runtimeContractDigest: 'r' }, {
      heartbeatIntervalMs: 15000, maxBufferedEvents: 100, maxBufferedBytes: 65536
    })
    const artifacts = new ArtifactCoordinator()
    const store = new LensStore(openDatabase(resolve('.'), join(path, 'lens.db')), events, artifacts)
    const task = await store.createTask('Pending artifact purge')
    const agent = await store.createAgent({
      taskId: String(task.task_id), name: 'Agent',
      defaults: { model: 'test/model', modelReasoningEffort: 'medium', policyPreset: 'Read' },
      definitions: [capabilitySearchSnapshot, echoSnapshot]
    })
    const enqueued = await store.enqueueMessage({
      agentId: String(agent.agent_id), clientId: 'sha256:client', idempotencyKey: 'pending-purge-1',
      requestDigest: 'sha256:pending-purge-1', text: 'start'
    })
    const step = await store.beginStep(String(enqueued.run_id))
    const attempt = await store.prepareAgentAttempt({
      stepId: String(step.step_id), model: 'test/model', modelReasoningEffort: 'medium',
      reason: 'initial', inputDigest: 'sha256:input', projectionDigest: 'sha256:projection',
      configDigest: 'sha256:config'
    })
    await store.startModelAttempt(String(attempt.attempt_id), Number(attempt.revision))
    const call = await store.createStreamCall({
      attemptId: String(attempt.attempt_id), providerCallId: 'provider-purge', toolOrdinal: 1,
      requestedCapability: 'system_echo', capabilityId: 'system_echo',
      definitionDigest: echoSnapshot.definitionDigest, arguments: { text: 'x' },
      policyValue: 'read_only', effectScope: 'read_only',
      concurrency: { safe: true, claims: [{ key: 'global:echo', access: 'read' }], reason: 'read' },
      initialState: 'QUEUED', errorCode: null
    })
    await store.closeModelStream({
      attemptId: String(attempt.attempt_id), text: '', thinking: '',
      toolParts: [{ part_id: 'part:purge', type: 'tool_use', call_id: call.call_id }]
    })
    await store.startCall(String(call.call_id), Number(call.revision))
    const result = await store.completeCall({
      callId: String(call.call_id), expectedRevision: Number(call.revision) + 1,
      outcome: 'success', text: 'done', structured: null, truncated: false, errorCode: null
    })
    await store.yieldStepIfReady(String(step.step_id))
    const artifactId = 'artifact:pending-purge'
    const artifactPath = join(path, 'artifacts', 'pending.bin')
    store.database.prepare(`
      INSERT INTO artifacts(artifact_id, producer_call_id, file_path, sha256, byte_length, media_type, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(artifactId, String(call.call_id), artifactPath, 'sha256:file', 1, 'application/octet-stream', new Date().toISOString())
    store.database.prepare(`
      INSERT INTO result_artifacts(result_id, artifact_id, ordinal) VALUES (?, ?, 1)
    `).run(String(result.result_id), artifactId)
    const run = store.runsPage(String(agent.agent_id)).items[0] as Readonly<Record<string, unknown>>
    await store.cancelRun(String(agent.agent_id), String(enqueued.run_id), Number(run.revision))
    const taskDetail = store.taskDetail(String(task.task_id)) as Readonly<Record<string, unknown>>
    const archived = await store.archiveTask(
      String(task.task_id),
      Number((taskDetail.task as Readonly<Record<string, unknown>>).revision),
      null
    )
    await artifacts.register(artifactPath)
    await expect(store.purgeTask(String(task.task_id), Number(archived.revision)))
      .rejects.toMatchObject({ code: 'PURGE_REFERENCE_CONFLICT' })
    await artifacts.unregister(artifactPath)
    const purged = await store.purgeTask(String(task.task_id), Number(archived.revision))
    expect(purged).toMatchObject({ ok: true })
    expect(purged.artifact_paths).toEqual([artifactPath])
    store.close()
  })

  it('purges a Task graph with subagents and retry chains leaf-to-root', async () => {
    const { store } = await createStore()
    const task = await store.createTask('Purge graph')
    const root = await store.createAgent({
      taskId: String(task.task_id), name: 'Root',
      defaults: { model: 'test/model', modelReasoningEffort: 'medium', policyPreset: 'Read' },
      definitions: [capabilitySearchSnapshot]
    })
    await store.createAgent({
      taskId: String(task.task_id), parentAgentId: String(root.agent_id), name: 'Child',
      defaults: { model: 'test/model', modelReasoningEffort: 'medium', policyPreset: 'Read' },
      definitions: [capabilitySearchSnapshot]
    })
    const enqueued = await store.enqueueMessage({
      agentId: String(root.agent_id), clientId: 'sha256:client', idempotencyKey: 'purge-graph-1',
      requestDigest: 'sha256:purge-graph-1', text: 'start'
    })
    store.database.prepare(`
      UPDATE runs SET status = 'FAILED', error_code = 'COMPACTION_FAILED', ended_at = ?, revision = revision + 1
      WHERE run_id = ?
    `).run(new Date().toISOString(), enqueued.run_id)
    const failed = store.runsPage(String(root.agent_id)).items[0] as Readonly<Record<string, unknown>>
    const retried = await store.retryRun(String(root.agent_id), String(enqueued.run_id), Number(failed.revision))
    const live = (store.runsPage(String(root.agent_id)).items as Readonly<Record<string, unknown>>[])
      .find((run) => String(run.run_id) === String(retried.run_id))
    expect(live).toBeDefined()
    await store.cancelRun(String(root.agent_id), String(retried.run_id), Number(live?.revision))
    // The cancelled retry Run leaves the PendingMessage intact, so a fresh READY Run
    // is created. Consume the pending work, then cancel that Run to reach quiescence.
    const pendingRun = (store.runsPage(String(root.agent_id)).items as Readonly<Record<string, unknown>>[])
      .find((run) => String(run.status) === 'READY')
    expect(pendingRun).toBeDefined()
    await store.beginStep(String(pendingRun?.run_id))
    const steppedRun = (store.runsPage(String(root.agent_id)).items as Readonly<Record<string, unknown>>[])
      .find((run) => String(run.run_id) === String(pendingRun?.run_id))
    await store.cancelRun(String(root.agent_id), String(pendingRun?.run_id), Number(steppedRun?.revision))
    const taskDetail = store.taskDetail(String(task.task_id)) as Readonly<Record<string, unknown>>
    const archived = await store.archiveTask(
      String(task.task_id),
      Number((taskDetail.task as Readonly<Record<string, unknown>>).revision),
      null
    )
    const purged = await store.purgeTask(String(task.task_id), Number(archived.revision))
    expect(purged).toMatchObject({ ok: true })
    expect(store.taskPage('all').items).toHaveLength(0)
    for (const table of [
      'agents', 'agent_sessions', 'runs', 'steps', 'messages', 'pending_messages',
      'message_ingress_requests', 'model_attempts', 'calls', 'results', 'artifacts',
      'context_turn_groups', 'context_items', 'agent_assigned_capabilities',
      'agent_loaded_capabilities', 'attempt_capability_schemas', 'call_partitions',
      'attempt_tool_ordinals', 'context_overrides', 'attempt_side_effect_ledgers',
      'projection_decisions'
    ]) {
      const count = store.database.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get() as number
      expect(count, table).toBe(0)
    }
    const revisionRows = store.database.prepare(
      'SELECT collection_key FROM collection_revisions'
    ).all() as Readonly<Record<string, unknown>>[]
    const ownerKeys = revisionRows.map((row) => String(row.collection_key))
    expect(ownerKeys.every((key) => !/^(task|agent|run|step):/.test(key))).toBe(true)
    store.close()
  })
})

const capabilitySearchSnapshot = {
  definition: {
    id: 'capability_search', version: '1', name: 'Search', kind: 'tool' as const,
    shortDescription: 'Search', searchHints: [], loadMode: 'eager' as const,
    modelSurfaces: ['callable_schema' as const], inputSchema: Type.Object({}),
    adapterId: 'test', staticEffectScope: 'read_only' as const,
    defaultAssignment: 'all_new_agents' as const, timeoutMs: 1000, outputLimitBytes: 1000
  },
  definitionJson: '{"id":"capability_search"}',
  definitionDigest: 'sha256:definition',
  catalogEntry: {
    capability_id: 'capability_search', kind: 'tool' as const, name: 'Search',
    short_description: 'Search', search_hints: [], load_mode: 'eager' as const,
    model_surfaces: ['callable_schema' as const], definition_version: '1',
    definition_digest: 'sha256:definition'
  }
}

const echoSnapshot = {
  definition: {
    id: 'system_echo', version: '1', name: 'Echo', kind: 'function' as const,
    shortDescription: 'Echo', searchHints: [], loadMode: 'eager' as const,
    modelSurfaces: ['callable_schema' as const], inputSchema: Type.Object({ text: Type.String() }),
    adapterId: 'test.echo', staticEffectScope: 'read_only' as const,
    defaultAssignment: 'all_new_agents' as const, timeoutMs: 1000, outputLimitBytes: 1000
  },
  definitionJson: '{"id":"system_echo"}',
  definitionDigest: 'sha256:echo',
  catalogEntry: {
    capability_id: 'system_echo', kind: 'function' as const, name: 'Echo',
    short_description: 'Echo', search_hints: [], load_mode: 'eager' as const,
    model_surfaces: ['callable_schema' as const], definition_version: '1',
    definition_digest: 'sha256:echo'
  }
}

const deferredEchoSnapshot = {
  definition: {
    ...echoSnapshot.definition,
    id: 'deferred_echo',
    name: 'Deferred echo',
    loadMode: 'deferred' as const
  },
  definitionJson: '{"id":"deferred_echo","loadMode":"deferred"}',
  definitionDigest: 'sha256:deferred-echo',
  catalogEntry: {
    ...echoSnapshot.catalogEntry,
    capability_id: 'deferred_echo',
    name: 'Deferred echo',
    load_mode: 'deferred' as const,
    definition_digest: 'sha256:deferred-echo'
  }
}

const promptInstructionSnapshot = {
  definition: {
    id: 'guided_echo',
    version: '1',
    name: 'Guided Echo',
    kind: 'function' as const,
    shortDescription: 'Echo with guidance.',
    searchHints: [],
    loadMode: 'eager' as const,
    modelSurfaces: ['prompt_instruction' as const],
    promptText: 'Always confirm the echoed text verbatim.',
    adapterId: 'test.guided-echo',
    staticEffectScope: 'read_only' as const,
    defaultAssignment: 'all_new_agents' as const,
    timeoutMs: 1000,
    outputLimitBytes: 1000
  },
  definitionJson: '{"id":"guided_echo","modelSurfaces":["prompt_instruction"],"promptText":"Always confirm the echoed text verbatim."}',
  definitionDigest: 'sha256:guided-echo',
  catalogEntry: {
    capability_id: 'guided_echo',
    kind: 'function' as const,
    name: 'Guided Echo',
    short_description: 'Echo with guidance.',
    search_hints: [],
    load_mode: 'eager' as const,
    model_surfaces: ['prompt_instruction' as const],
    definition_version: '1',
    definition_digest: 'sha256:guided-echo'
  }
}

async function createStore(): Promise<{ store: LensStore; path: string }> {
  const path = await mkdtemp(join(tmpdir(), 'lens-store-'))
  temporary.push(path)
  const events = new EventBus({ configDigest: 'c', pairDigest: 'p', runtimeContractDigest: 'r' }, {
    heartbeatIntervalMs: 15000, maxBufferedEvents: 100, maxBufferedBytes: 65536
  })
  const database = openDatabase(resolve('.'), join(path, 'lens.db'))
  return { store: new LensStore(database, events), path }
}
