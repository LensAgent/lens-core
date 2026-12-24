import { schemaFailureContent } from './tool-schema-errors.js'
import { isWaitTool } from './time.js'
import { backgroundReceipt } from '../core/call-receipt.js'
import { runLocalProgram } from './ptc.js'
import { jsonValue } from '../core/codec.js'
import { fail, type CapabilityInvocation, type CapabilityOutput, type EffectScope, type Json, type ModelToolBridgeInput, type Policy } from '../core/domain.js'
import type { ConfigRuntime } from '../config/runtime.js'
import type { Document, Store } from '../store/store.js'
import type { CallRuntime } from './calls.js'
import { claimsConflict, type CapabilityRegistry, type ResourceClaim } from './capabilities.js'
import { isImageMediaType } from './images.js'
import { decidePolicy, policyPrompt } from './policy.js'
import { reviewFailure, type AutoReviewer } from './review.js'
import type { EventBus } from './events.js'
import {
  asError,
  businessInput,
  errorCode,
  jsonObject,
  policyValue,
  requireString,
  requireStrings,
  toolTimeout,
  wrapInput,
  type AuthorizeModel,
  type PtcState,
  type Sample
} from './agent-helpers.js'

export interface AgentCallHost {
  readonly store: Store
  readonly config: ConfigRuntime
  readonly registry: CapabilityRegistry
  readonly calls: CallRuntime
  readonly reviewer: AutoReviewer
  readonly events: EventBus
  readonly authorizeModel: AuthorizeModel
}

export function materializeCalls(host: AgentCallHost, projectId: string, agent: Document, stepId: string, sample: Sample): readonly string[] {
  const callIds: string[] = []
  let partitionId: string | null = null
  let partitionClaims: ResourceClaim[] = []
  const workspace = host.store.defaultWorkspace(projectId)
  const workspaceId = requireString(workspace.id)
  const workspacePaths = requireStrings(workspace.paths)
  for (const block of sample.tools) {
    let args = isWaitTool(block.name) ? block.arguments : businessInput(block.arguments)
    let assignment: Document
    let claims: readonly ResourceClaim[]
    let effect: EffectScope
    let policy: Policy
    let decision: ReturnType<typeof decidePolicy>
    try {
      if (!sample.nativeCapabilities.includes(block.name)) fail('CAPABILITY_NOT_LOADED', 403, `Capability ${block.name} is not in the native request manifest.`)
      assignment = host.store.getCapabilityAssignment(projectId, requireString(agent.id), block.name)
      if (assignment.loaded !== true) fail('CAPABILITY_NOT_LOADED', 403, `Capability ${block.name} is not loaded.`)
      const timeout = toolTimeout(block.arguments)
      if (!Number.isSafeInteger(timeout)) fail('CALL_ARGUMENTS_INVALID', 400, 'timeout_ms must be an integer.')
      const schema = host.registry.get(block.name).inputSchema
      if (!isWaitTool(block.name) && wrapInput(schema)) {
        if (!jsonObject(args) || !('arguments' in args) || Object.keys(args).length !== 1) {
          fail('CALL_ARGUMENTS_INVALID', 400, 'Expected a nested arguments object for this tool.')
        }
        args = args.arguments ?? null
      }
      effect = host.registry.effect(block.name, args)
      claims = host.registry.claims(block.name, { projectId, workspaceId, workspacePaths, arguments: args })
      policy = policyValue(assignment.policy)
      decision = decidePolicy(policy, effect)
    } catch (error) {
      const validationPartition = host.store.createPartition(projectId, stepId, 'serial')
      const call = host.store.createCall(projectId, {
        workspaceId,
        agentId: requireString(agent.id),
        stepId,
        attemptId: sample.attemptId,
        partitionId: requireString(validationPartition.id),
        source: 'llm',
        capabilityId: block.name,
        providerCallId: block.providerId,
        callOrdinal: block.ordinal,
        arguments: args,
        effect: 'full',
        state: 'QUEUED'
      })
      const callId = requireString(call.id)
      const failedCode = errorCode(error)
      host.store.failQueuedCall(projectId, callId, failedCode, asError(error).message, schemaFailureContent(error) ?? { error_code: failedCode })
      callIds.push(callId)
      partitionId = null
      partitionClaims = []
      continue
    }
    const conflict = block.name === 'programmatic_tool_run' || partitionClaims.some((existing) => claimsConflict([existing], claims))
    if (partitionId === null || conflict) {
      const partition = host.store.createPartition(projectId, stepId, conflict ? 'serial' : 'parallel')
      partitionId = requireString(partition.id)
      partitionClaims = []
    }
    partitionClaims.push(...claims)
    const call = host.store.createCall(projectId, {
      workspaceId,
      agentId: requireString(agent.id),
      stepId,
      attemptId: sample.attemptId,
      partitionId,
      source: 'llm',
      capabilityId: block.name,
      providerCallId: block.providerId,
      callOrdinal: block.ordinal,
      arguments: args,
      ...(decision.state === 'WAITING' && !decision.autoReview ? { prompt: policyPrompt(block.name) } : {}),
      effect,
      policy,
      state: decision.state,
      ...(decision.waitReason === undefined ? {} : { waitReason: decision.waitReason })
    })
    const callId = requireString(call.id)
    callIds.push(callId)
    if (conflict) {
      partitionId = null
      partitionClaims = []
    }
  }
  return callIds
}

async function reviewCall(host: AgentCallHost, projectId: string, call: Document, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  const authorize = (): void => { host.authorizeModel(projectId, requireString(call.step_id)) }
  authorize()
  const callId = requireString(call.id)
  const agentId = requireString(call.agent_id)
  const context = host.store.autoReviewContext(projectId, agentId)
  const snapshot = host.config.current
  const assignment = host.store.getCapabilityAssignment(projectId, agentId, requireString(call.capability_id))
  const runId = requireString(host.store.getStep(projectId, requireString(call.step_id)).run_id)
  const goal = requireString(host.store.getRunGoal(projectId, runId).content)
  const definition = host.registry.get(requireString(call.capability_id))
  const evidence = [...context.evidence, { capability_description: definition.description, input_schema: jsonValue(definition.inputSchema) }]
  let review = await host.reviewer.review(goal, call, signal, { ...context, evidence }, authorize).catch(() => {
    signal.throwIfAborted()
    return reviewFailure('AUTO_REVIEW_FAILED', 'Auto review could not complete; user approval is required.')
  })
  signal.throwIfAborted()
  authorize()
  const current = host.store.getCall(projectId, callId)
  if (current.state !== 'WAITING' || current.wait_reason !== 'policy_review' || current.revision !== call.revision && !(current.delivery === 'background' && current.revision === Number(call.revision) + 1)) return
  const latest = host.store.autoReviewContext(projectId, agentId)
  const latestAssignment = host.store.listCapabilities(projectId, agentId).find(entry => entry.capability_id === call.capability_id)
  if (host.config.current !== snapshot || JSON.stringify(assignment) !== JSON.stringify(latestAssignment) ||
      JSON.stringify(context.authorization) !== JSON.stringify(latest.authorization) ||
      JSON.stringify(context.workspacePaths) !== JSON.stringify(latest.workspacePaths)) {
    review = reviewFailure('AUTO_REVIEW_CONTEXT_CHANGED', 'Authorization, workspace or policy changed during review; user approval is required.')
  }
  host.store.reviewCall(projectId, callId, review)
  if (review.status !== 'reviewed' || review.outcome !== 'allow') {
    host.events.emit(projectId, host.store.stateRevision(), 'attention.required', { code: 'CALL_REVIEW_REQUIRED', entity_type: 'call', entity_id: callId, agent_id: agentId })
  }
}

export function dispatchCall(host: AgentCallHost, projectId: string, callId: string, signal: AbortSignal): void {
  const call = host.store.getCall(projectId, callId)
  if (call.state === 'WAITING' && call.wait_reason === 'policy_review') {
    host.calls.dispatch(projectId, callId, signal, reviewSignal => reviewCall(host, projectId, call, reviewSignal))
  } else if (call.state === 'QUEUED') host.calls.dispatch(projectId, callId, signal)
}

export async function executePartitions(host: AgentCallHost, projectId: string, callIds: readonly string[], sample: Sample, signal: AbortSignal): Promise<void> {
  const partitions: string[][] = []
  let currentId: string | null = null
  for (const callId of callIds) {
    const call = host.store.getCall(projectId, callId)
    const partitionId = requireString(call.partition_id)
    if (partitionId !== currentId) {
      partitions.push([])
      currentId = partitionId
    }
    partitions[partitions.length - 1]?.push(callId)
  }
  for (const partition of partitions) {
    for (const callId of partition) {
      dispatchCall(host, projectId, callId, signal)
    }
    await Promise.all(partition.map(callId => {
      const call = host.store.getCall(projectId, callId)
      const block = sample.tools.find(tool => tool.ordinal === call.call_ordinal)
      return awaitCall(host, projectId, callId, isWaitTool(call.capability_id) ? -1 : toolTimeout(block?.arguments), signal)
    }))
  }
}

export async function awaitCall(host: AgentCallHost, projectId: string, callId: string, timeout: number, signal: AbortSignal): Promise<Json | undefined> {
  const read = (): Document | undefined => {
    const call = host.store.getCall(projectId, callId)
    return call.state === 'TERMINAL' ? call : undefined
  }
  if (timeout < 0) {
    await host.store.waitForEvents([projectId], read, signal)
    return
  }
  if (timeout > 0) {
    // Admission, including policy approval and scheduler contention, precedes execution.
    const started = await host.events.waitFor(projectId, () => {
      const call = host.store.getCall(projectId, callId)
      return call.state === 'RUNNING' || call.state === 'TERMINAL' ? call : undefined
    }, signal)
    if (started.state === 'TERMINAL') return
    const elapsed = Math.max(0, Date.now() - Date.parse(requireString(started.updated_at)))
    const deadline = performance.now() + timeout - elapsed
    while (performance.now() < deadline) {
      const remaining = Math.max(1, Math.ceil(deadline - performance.now()))
      if (await host.store.waitForEvents([projectId], read, signal, Math.min(remaining, 2147483647))) return
    }
  }
  if (read()) return
  const call = host.store.detachCall(projectId, callId)
  if (call.state !== 'TERMINAL') return backgroundReceipt(call)
}

export async function executeProgram(host: AgentCallHost, invocation: CapabilityInvocation): Promise<CapabilityOutput> {
  if (invocation.agentId === null) fail('AGENT_REQUIRED', 409, 'Local PTC requires an Agent.')
  const root = host.store.getCall(invocation.projectId, invocation.callId)
  if (root.step_id === null || root.attempt_id === null) fail('PTC_CONTEXT_REQUIRED', 409, 'Local PTC requires an Agent model attempt.')
  const input = invocation.arguments
  if (!jsonObject(input) || typeof input.program !== 'string') fail('CALL_ARGUMENTS_INVALID', 400, 'program must be a string.')
  const attempt = host.store.getAttempt(invocation.projectId, requireString(root.attempt_id))
  const frozen = Array.isArray(attempt.capabilities) ? attempt.capabilities.filter(jsonObject).map((entry) => requireString(entry.capability_id)) : []
  const selected = input.capabilityIds === undefined ? frozen.filter((id) => id !== 'programmatic_tool_run') : requireStrings(input.capabilityIds)
  if (selected.some((id) => id === 'programmatic_tool_run' || !frozen.includes(id))) fail('CAPABILITY_NOT_LOADED', 403, 'PTC capabilities must belong to the frozen model attempt.')
  const capabilityIds = selected.filter((id) => id !== 'programmatic_tool_run')
  const limits = host.config.current.config.localPtc
  const state: PtcState = {
    attemptId: requireString(root.attempt_id), stepId: requireString(root.step_id),
    agent: host.store.getAgent(invocation.projectId, invocation.agentId), capabilityIds,
    maxToolCalls: limits?.maxToolCalls ?? 32,
    ...(invocation.authorization === undefined ? {} : { authorization: invocation.authorization }),
    providerCalls: new Map([[invocation.callId, invocation.callId]]), rootCallIds: new Set([invocation.callId]), nestedCount: 0
  }
  const imageArtifacts = new Set<string>()
  try {
    const content = await runLocalProgram({
      program: input.program, language: input.language === 'typescript' ? 'typescript' : 'javascript',
      capabilityIds, timeoutMs: limits?.timeoutMs ?? 30000, maxToolCalls: state.maxToolCalls,
      state: host.store.programState(invocation.projectId, invocation.agentId),
      notify: text => host.events.emit(invocation.projectId, host.store.stateRevision(), 'runtime.notice', {
        code: 'PTC_NOTIFY', call_id: invocation.callId, agent_id: invocation.agentId, text
      }),
      signal: invocation.signal,
      execute: async (capabilityId, args, ordinal, signal, timeout) => {
        const result = await executePtcNested(host, invocation.projectId, state, {
          capabilityId, arguments: args, ordinal, providerCallId: `${invocation.callId}:${ordinal}`, parentProviderCallId: invocation.callId
        }, signal, timeout)
        if (jsonObject(result) && Array.isArray(result.artifact_ids)) {
          for (const id of result.artifact_ids) {
            if (typeof id === 'string' && isImageMediaType(host.store.getArtifact(invocation.projectId, id).media_type)) imageArtifacts.add(id)
          }
        }
        return result
      }
    })
    const images: string[] = []
    if (jsonObject(content) && Array.isArray(content.images)) {
      for (const entry of content.images) {
        if (typeof entry !== 'string' || entry.length === 0) fail('INVALID_IMAGE', 400, 'Expected an image Artifact ID string.')
        if (!imageArtifacts.has(entry) && !isImageMediaType(host.store.getAgentArtifact(invocation.projectId, invocation.agentId, entry).media_type)) {
          fail('INVALID_IMAGE', 400, 'Expected an image Artifact owned by this Agent.')
        }
        images.push(entry)
      }
    }
    return { content, artifactReferences: images }
  } finally {
    for (const callId of state.providerCalls.values()) {
      if (callId === invocation.callId) continue
      const call = host.store.getCall(invocation.projectId, callId)
      if (call.delivery !== 'background' && call.state !== 'TERMINAL') host.calls.cancel(invocation.projectId, callId)
    }
  }
}

async function executePtcNested(host: AgentCallHost, projectId: string, state: PtcState, input: ModelToolBridgeInput, signal: AbortSignal, timeout: number): Promise<Json> {
  if (signal.aborted) return { error_code: 'CALL_CANCELLED' }
  if (input.parentProviderCallId === undefined) return { error_code: 'POLICY_REQUIRES_DIRECT_CALL' }
  if (!Number.isSafeInteger(timeout)) return { error_code: 'CALL_ARGUMENTS_INVALID', error_message: 'timeout_ms must be an integer.' }
  if (isWaitTool(input.capabilityId) && timeout !== -1) {
    return { error_code: 'CALL_ARGUMENTS_INVALID', error_message: 'Pass timeout_ms in the wait arguments, without execution options.' }
  }
  if (input.capabilityId === 'programmatic_tool_run' || !state.capabilityIds.includes(input.capabilityId)) {
    return { error_code: 'CAPABILITY_NOT_LOADED' }
  }
  const parentCallId = state.providerCalls.get(input.parentProviderCallId)
  if (parentCallId === undefined || !state.rootCallIds.has(parentCallId) || host.store.getCall(projectId, parentCallId).state !== 'RUNNING') {
    return { error_code: 'CALL_STATE_CONFLICT' }
  }
  const authorization = host.authorizeModel(projectId, null, state.authorization)
  if (authorization !== undefined) state.authorization = authorization
  const existing = state.providerCalls.get(input.providerCallId)
  if (existing !== undefined) return ptcResult(host, projectId, existing, signal)
  if (state.nestedCount >= state.maxToolCalls) return { error_code: 'CALL_ARGUMENTS_INVALID', reason: 'PTC tool call limit exceeded.' }
  state.nestedCount += 1
  const partition = host.store.createPartition(projectId, state.stepId, 'serial')
  const workspace = host.store.defaultWorkspace(projectId)
  const workspaceId = requireString(workspace.id)
  let definition: ReturnType<CapabilityRegistry['get']> | null = null
  let failedCode: string | null = null
  let failedMessage: string | null = null
  let failureContent: Readonly<Record<string, Json>> | undefined
  let effect: EffectScope = 'full'
  let policy: Policy | undefined
  let decision: ReturnType<typeof decidePolicy> | undefined
  try {
    definition = host.registry.get(input.capabilityId)
    const assignment = host.store.getCapabilityAssignment(projectId, requireString(state.agent.id), input.capabilityId)
    policy = policyValue(assignment.policy)
    if (assignment.loaded !== true) fail('CAPABILITY_NOT_LOADED', 403, `Capability ${input.capabilityId} is not loaded.`)
    host.registry.claims(input.capabilityId, { projectId, workspaceId, workspacePaths: requireStrings(workspace.paths), arguments: input.arguments })
    effect = host.registry.effect(input.capabilityId, input.arguments)
    decision = decidePolicy(policy, effect)
  } catch (error) {
    failedCode = errorCode(error)
    failedMessage = asError(error).message
    failureContent = schemaFailureContent(error)
  }
  const call = host.store.createCall(projectId, {
    workspaceId,
    agentId: requireString(state.agent.id),
    stepId: state.stepId,
    attemptId: state.attemptId,
    partitionId: requireString(partition.id),
    parentCallId,
    ...(authorization === undefined ? {} : { authorization }),
    source: 'program',
    capabilityId: input.capabilityId,
    providerCallId: input.providerCallId,
    arguments: input.arguments,
    ...(decision?.state === 'WAITING' && !decision.autoReview ? { prompt: policyPrompt(input.capabilityId) } : {}),
    effect,
    ...(policy === undefined ? {} : { policy }),
    state: decision?.state ?? 'QUEUED',
    ...(decision?.waitReason === undefined ? {} : { waitReason: decision.waitReason })
  })
  const callId = requireString(call.id)
  state.providerCalls.set(input.providerCallId, callId)
  if (definition === null || failedCode !== null) {
    host.store.failQueuedCall(projectId, callId, failedCode ?? 'CAPABILITY_NOT_FOUND', failedMessage, failureContent ?? { error_code: failedCode ?? 'CAPABILITY_NOT_FOUND' })
  } else {
    if (decision?.state === 'WAITING' && !decision.autoReview) {
      host.events.emit(projectId, host.store.stateRevision(), 'attention.required', { code: 'CALL_WAITING_USER', entity_type: 'call', entity_id: callId, agent_id: state.agent.id ?? null })
    }
    dispatchCall(host, projectId, callId, signal)
  }
  return await awaitCall(host, projectId, callId, timeout, signal) ?? ptcResult(host, projectId, callId, signal)
}

async function ptcResult(host: AgentCallHost, projectId: string, callId: string, signal: AbortSignal): Promise<Json> {
  await host.calls.waitAll(projectId, [callId], signal)
  signal.throwIfAborted()
  const call = host.store.getCall(projectId, callId)
  const result = call.result
  if (!jsonObject(result)) return { error_code: 'RESULT_NOT_FOUND' }
  const artifactIds = host.store.resultDocument(projectId, requireString(result.id)).artifact_ids
  return {
    outcome_unknown: call.outcome_unknown ?? false,
    outcome: result.outcome ?? 'failed',
    content: result.content ?? {},
    ...(Array.isArray(artifactIds) && artifactIds.length > 0 ? { artifact_ids: artifactIds } : {}),
    error_code: result.error_code ?? null,
    error_message: result.error_message ?? null
  }
}
