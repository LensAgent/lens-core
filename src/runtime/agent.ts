import { initialCapabilities, roleSettings } from './agent-defaults.js'
import { assertContextBoundaries } from '../core/context-boundaries.js'
import { programTools } from './ptc-types.js'
import { fail, LensError, type CapabilityInvocation, type CapabilityOutput, type Json, type ModelResponse } from '../core/domain.js'
import type { ConfigRuntime, ConfigSnapshot } from '../config/runtime.js'
import type { Document, Store } from '../store/store.js'
import type { CallRuntime } from './calls.js'
import type { CapabilityRegistry } from './capabilities.js'
import { authorizeNativeSearch, resolveWebSearch } from './web-settings.js'
import type { ContextEngine, PreparedContext } from './context.js'
import { compileModelRequest, providerToolDefinitions, type AiModelGateway } from './model.js'
import type { AutoReviewer } from './review.js'
import { resolveReasoningEffort } from './profile.js'
import { prepareModelAttempt } from './model-attempt.js'
import { compactionRange, compactionThreshold } from './compaction.js'
import type { EventBus } from './events.js'
import { ModelRetryBudget } from './model-retry.js'
import { buildRequestFrame } from './request-frame.js'
import { authorityAllows, type AccessPermission, type AuthorityValidator, type RunAuthority } from '../contracts/authorization.js'
import {
  asError,
  buildModelTools,
  errorCode,
  errorReason,
  isContextLimitError,
  jsonObject,
  modelCandidates,
  requireString,
  selectNativeTools,
  waitForFlush,
  withExecutionOptions,
  type Sample,
  type ShellDiscovery,
  type StepShells,
  type SubagentCreateInput,
  type ToolBlock
} from './agent-helpers.js'
import { executePartitions, executeProgram, materializeCalls, type AgentCallHost } from './agent-calls.js'
import { summarizeForCompaction, type CompactionHost } from './agent-compaction.js'

export type { ShellDiscovery, SubagentCreateInput }

const MAX_STEPS_PER_RUN = 64

export class AgentRuntime {
  readonly #controllers = new Map<string, AbortController>()
  readonly #running = new Map<string, Promise<void>>()
  readonly #compactions = new Map<string, { readonly controller: AbortController; readonly finished: Promise<void>; readonly preemptible: boolean; readonly idle: boolean; readonly clientId?: string }>()
  readonly #wakeRequested = new Set<string>()
  readonly #callHost: AgentCallHost
  readonly #compactionHost: CompactionHost
  #closed = false

  constructor(
    readonly store: Store,
    readonly config: ConfigRuntime,
    readonly context: ContextEngine,
    readonly gateway: AiModelGateway,
    readonly registry: CapabilityRegistry,
    readonly calls: CallRuntime,
    readonly reviewer: AutoReviewer,
    readonly events: EventBus,
    readonly refreshCapabilities: () => void | Promise<void> = () => {},
    readonly authorize?: AuthorityValidator,
    readonly discoverShells?: ShellDiscovery
  ) {
    const authorizeModel = (projectId: string, stepId: string | null, authorization?: RunAuthority, permission?: AccessPermission) =>
      this.#authorizeModel(projectId, stepId, authorization, permission)
    this.#callHost = { store, config, registry, calls, reviewer, events, authorizeModel }
    this.#compactionHost = { store, config, gateway, registry, authorizeModel }
  }

  wake(projectId: string, agentId: string): void {
    if (this.#closed) return
    const key = `${projectId}:${agentId}`
    const compaction = this.#compactions.get(key)
    if (compaction?.preemptible === true) compaction.controller.abort(new LensError('COMPACTION_SUPERSEDED', 409, 'New input interrupted Compaction.'))
    if (this.#running.has(key)) {
      this.#wakeRequested.add(key)
      return
    }
    const controller = new AbortController()
    this.#controllers.set(key, controller)
    const running = (async () => {
      if (compaction !== undefined) await compaction.finished
      controller.signal.throwIfAborted()
      await this.#runAvailable(projectId, agentId, controller.signal)
    })()
      .catch((error: unknown) => {
        if (!controller.signal.aborted) this.#terminateCurrent(projectId, agentId, error)
      })
      .finally(() => {
        this.#running.delete(key)
        const wakeAgain = this.#wakeRequested.delete(key)
        this.#controllers.delete(key)
        if (wakeAgain) this.wake(projectId, agentId)
      })
    this.#running.set(key, running)
  }

  cancel(projectId: string, agentId: string, includeBackground = true, source = 'user'): void {
    this.#wakeRequested.delete(`${projectId}:${agentId}`)
    for (const callId of this.store.activeCallIds(projectId, agentId)) {
      const call = this.store.getCall(projectId, callId)
      if (call.state !== 'TERMINAL' && (includeBackground || !this.store.isBackground(projectId, call))) this.calls.cancel(projectId, callId)
    }
    this.store.cancelAgent(projectId, agentId, includeBackground, source)
    this.store.deliverCallEvents(projectId, agentId)
    this.#controllers.get(`${projectId}:${agentId}`)?.abort(new Error('Agent cancelled.'))
    this.#compactions.get(`${projectId}:${agentId}`)?.controller.abort(new LensError('COMPACTION_CANCELLED', 409, 'Compaction was cancelled.'))
  }

  hasActiveCompactions(): boolean { return this.#compactions.size > 0 }

  revokeCompactions(clientId: string): void {
    for (const compaction of this.#compactions.values()) {
      if (compaction.clientId === clientId) compaction.controller.abort(new LensError('AUTHORIZATION_REVOKED', 403, 'The originating authorization was revoked.'))
    }
  }

  cancelIdleCompaction(projectId: string, agentId: string): void {
    const compaction = this.#compactions.get(`${projectId}:${agentId}`)
    if (compaction?.idle === true) compaction.controller.abort(new LensError('IDLE_COMPACTION_DISABLED', 409, 'Idle Compaction was disabled.'))
  }

  cancelIdleCompactions(): void {
    for (const compaction of this.#compactions.values()) {
      if (compaction.idle) compaction.controller.abort(new LensError('IDLE_COMPACTION_DISABLED', 409, 'Idle Compaction was disabled.'))
    }
  }

  async close(): Promise<void> {
    this.#closed = true
    for (const key of this.#controllers.keys()) {
      const [projectId, agentId] = key.split(':')
      if (projectId !== undefined && agentId !== undefined) this.cancel(projectId, agentId)
    }
    for (const compaction of this.#compactions.values()) compaction.controller.abort(new LensError('COMPACTION_CANCELLED', 409, 'Compaction was cancelled.'))
    await Promise.allSettled([...this.#running.values(), ...[...this.#compactions.values()].map(entry => entry.finished)])
  }

  async compact(projectId: string, agentId: string, expectedContextRevision: number, focus: string | undefined, signal: AbortSignal, authorization?: RunAuthority): Promise<Document> {
    this.#authorizeModel(projectId, null, authorization)
    const agent = this.store.getAgent(projectId, agentId)
    if (agent.context_revision !== expectedContextRevision) fail('REVISION_CONFLICT', 409, 'The Context changed before Compaction.')
    if (agent.state !== 'IDLE' || this.#running.has(`${projectId}:${agentId}`)) fail('AGENT_BUSY', 409, 'The Agent must be idle before manual Compaction.')
    if (this.#compactions.has(`${projectId}:${agentId}`)) fail('COMPACTION_IN_PROGRESS', 409, 'Compaction is already running for this Agent.')
    const snapshot = this.config.current
    const selected = this.gateway.resolve(requireString(agent.model), snapshot.config)
    const prepared = this.context.prepare(projectId, agentId, snapshot.config, selected.contextWindowTokens, selected.profile)
    return this.#compact(projectId, agentId, null, prepared, snapshot, signal, focus, authorization)
  }

  async compactFromTool(projectId: string, agentId: string, focus: string | undefined, signal: AbortSignal, authorization?: RunAuthority): Promise<Document> {
    this.#authorizeModel(projectId, null, authorization)
    if (this.#compactions.has(`${projectId}:${agentId}`)) fail('COMPACTION_IN_PROGRESS', 409, 'Compaction is already running for this Agent.')
    const agent = this.store.getAgent(projectId, agentId)
    const snapshot = this.config.current
    const selected = this.gateway.resolve(requireString(agent.model), snapshot.config)
    const prepared = this.context.prepare(projectId, agentId, snapshot.config, selected.contextWindowTokens, selected.profile)
    return this.#compact(projectId, agentId, null, prepared, snapshot, signal, focus, authorization, { preemptible: false })
  }

  async compactIdle(projectId: string, agentId: string, settingsRevision: number, before: string, signal: AbortSignal, authorization: RunAuthority): Promise<void> {
    const key = `${projectId}:${agentId}`
    const snapshot = this.config.current
    const idle = snapshot.config.compaction?.idle
    if (this.#closed || idle?.enabled !== true || this.#running.has(key) || this.#compactions.has(key)) return
    signal.throwIfAborted()
    this.#authorizeModel(projectId, null, authorization)
    const agent = this.store.getAgent(projectId, agentId)
    if (agent.state !== 'IDLE') return
    const selected = this.gateway.resolve(requireString(agent.model), snapshot.config)
    const prepared = this.context.previewSource(this.context.capture(projectId, agentId), snapshot.config, selected.contextWindowTokens, selected.profile, undefined, projectId)
    if (prepared.estimate.expected < Math.ceil(selected.contextWindowTokens * (idle.thresholdPercent ?? 70) / 100)) return
    try { compactionRange(prepared) } catch (error) {
      if (error instanceof LensError && error.code === 'COMPACTION_NOT_NEEDED') return
      throw error
    }
    const previousAttempt = this.store.latestModelAttempt(projectId, agentId, 'compaction')
    const claim = this.store.claimIdleCompaction(projectId, agentId, prepared.sourceRevision, Number(prepared.source.agent.revision), settingsRevision, before)
    if (typeof claim.revision !== 'number' || typeof claim.last_started_at !== 'string') fail('DATABASE_CORRUPT', 503, 'Idle Compaction claim is invalid.')
    let outcome: 'succeeded' | 'failed' | 'superseded' = 'succeeded'
    let failedCode: string | null = null
    try {
      await this.#compact(projectId, agentId, null, prepared, snapshot, signal, undefined, authorization, { idleClaimRevision: claim.revision, preemptible: true })
    } catch (error) {
      failedCode = error instanceof LensError ? error.code : 'IDLE_COMPACTION_FAILED'
      outcome = ['COMPACTION_SUPERSEDED', 'IDLE_COMPACTION_DISABLED', 'IDLE_COMPACTION_STALE'].includes(failedCode) ? 'superseded' : 'failed'
    } finally {
      const latest = this.store.latestModelAttempt(projectId, agentId, 'compaction')
      const attemptId = latest !== null && latest.id !== previousAttempt?.id && latest.context_revision === prepared.sourceRevision
        && typeof latest.created_at === 'string' && latest.created_at >= claim.last_started_at && typeof latest.id === 'string' ? latest.id : null
      this.store.finishIdleCompaction(projectId, agentId, claim.revision, outcome, failedCode, attemptId)
    }
  }

  async createSubagent(projectId: string, input: SubagentCreateInput, signal: AbortSignal): Promise<Document> {
    const parent = this.store.getAgent(projectId, input.parentAgentId)
    let authorization = this.store.inheritAgentAuthority(projectId, input.parentAgentId, input.authorization ?? input.ingress?.authorization)
    authorization = this.#authorizeModel(projectId, null, authorization)
    if (input.ingress !== undefined) {
      const replay = this.store.ingressReplay(input.ingress)
      if (replay !== null) return replay
    }
    this.store.assertSubagentDepth(projectId, input.parentAgentId)
    await this.refreshCapabilities()
    signal.throwIfAborted()
    const snapshot = this.config.current
    const { model, modelReasoningEffort, policyPreset } = roleSettings(snapshot.config, 'subagent', input.model, input.modelReasoningEffort)
    const selected = this.gateway.resolve(model, snapshot.config)
    resolveReasoningEffort(snapshot.config, model, modelReasoningEffort)
    const assignments = initialCapabilities(snapshot.config, 'subagent', policyPreset, this.registry, this.store, projectId)
    let compactSummary: string | undefined
    let compactCoveredItemIds: readonly string[] | undefined
    let compactRetainedItemIds: readonly string[] | undefined
    let forkContext = input.forkContext
    if (input.forkContext === 'compact') {
      const parentModel = this.gateway.resolve(requireString(parent.model), snapshot.config)
      const prepared = this.context.prepareSource(this.store.contextSource(projectId, input.parentAgentId, true), snapshot.config, parentModel.contextWindowTokens, parentModel.profile)
      try {
        const range = compactionRange(prepared)
        compactCoveredItemIds = range.ids
        const covered = new Set(range.ids)
        compactRetainedItemIds = prepared.fullMessages.flatMap((message) => message.contextItemId !== undefined && !covered.has(message.contextItemId) ? [message.contextItemId] : [])
        compactSummary = await summarizeForCompaction(this.#compactionHost, projectId, input.parentAgentId, null, prepared, range.messages, snapshot, signal, input.compactFocus, authorization)
      } catch (error) {
        if (errorCode(error) !== 'COMPACTION_NOT_NEEDED') throw error
        forkContext = 'full'
      }
    }
    signal.throwIfAborted()
    authorization = this.#authorizeModel(projectId, null, this.store.inheritAgentAuthority(projectId, input.parentAgentId, authorization))
    const created = this.store.createSubagent(projectId, input.parentAgentId, {
      name: input.name,
      model,
      modelReasoningEffort,
      policyPreset,
      ...assignments,
      forkContext,
      expectedParentContextRevision: Number(parent.context_revision),
      ...(compactCoveredItemIds === undefined ? {} : { compactCoveredItemIds }),
      ...(compactRetainedItemIds === undefined ? {} : { compactRetainedItemIds }),
      ...(input.compactFocus === undefined ? {} : { compactFocus: input.compactFocus }),
      ...(compactSummary === undefined ? {} : { compactSummary }),
      ...(input.initialPrompt === undefined ? {} : { initialPrompt: input.initialPrompt }),
      ...(input.initialMessage === undefined ? {} : { initialMessage: input.initialMessage }),
      ...(authorization === undefined ? {} : { authorization }),
      ...(input.ingress === undefined ? {} : { ingress: input.ingress })
    })
    const agent = created.agent
    if (jsonObject(agent) && typeof agent.id === 'string') {
      this.context.prepare(projectId, agent.id, snapshot.config, selected.contextWindowTokens, selected.profile)
      if (created.run !== null) this.wake(projectId, agent.id)
    }
    return created
  }

  executeProgram(invocation: CapabilityInvocation): Promise<CapabilityOutput> {
    return executeProgram(this.#callHost, invocation)
  }

  async #runAvailable(projectId: string, agentId: string, signal: AbortSignal): Promise<void> {
    for (;;) {
      const claimed = this.store.claimRun(projectId, agentId)
      if (claimed === null) return
      let stepId = requireString(claimed.step.id)
      const consumedPending: Document[] = []
      try {
        for (let stepCount = 0; stepCount < MAX_STEPS_PER_RUN; stepCount += 1) {
          signal.throwIfAborted()
          this.#authorizeModel(projectId, stepId)
          await this.refreshCapabilities()
          signal.throwIfAborted()
          consumedPending.push(...this.store.consumePendingForStep(projectId, stepId))
          this.store.deliverCallEvents(projectId, agentId)
          const agent = this.store.getAgent(projectId, agentId)
          const configSnapshot = this.config.current
          const modelReference = requireString(agent.model)
          const resolved = this.gateway.resolve(modelReference, configSnapshot.config)
          const shells = await this.#stepShells(projectId, agentId, stepId, signal)
          this.#checkStepShells(projectId, agentId, stepId, shells)
          let prepared = this.context.previewSource(this.context.captureForStep(projectId, agentId, shells?.catalog), configSnapshot.config, resolved.contextWindowTokens, resolved.profile, undefined, projectId)
          if (prepared.estimate.expected >= compactionThreshold(configSnapshot.config, modelReference, resolved.contextWindowTokens)) {
            await this.#compact(projectId, agentId, stepId, prepared, configSnapshot, signal)
            prepared = this.context.previewSource(this.context.captureForStep(projectId, agentId, shells?.catalog), configSnapshot.config, resolved.contextWindowTokens, resolved.profile, undefined, projectId)
          }
          const sample = await this.#sample(projectId, agent, stepId, prepared, configSnapshot, signal, consumedPending, shells)
          this.#checkStepShells(projectId, agentId, stepId, shells)
          signal.throwIfAborted()
          this.#authorizeModel(projectId, stepId)
          // Later compaction failures must not requeue input already handled by this sample.
          consumedPending.length = 0
          const toolCalls = sample.tools.map(entry => ({ id: entry.providerId, name: entry.name, arguments: entry.arguments }))
          const callIds = this.store.commitBatch(projectId, () => {
            if (sample.response !== undefined) this.store.appendModelResponse(projectId, agentId, stepId, sample.text, toolCalls, sample.response)
            else if (sample.text.length > 0) this.store.appendAssistantMessage(projectId, agentId, stepId, sample.text)
            if (sample.tools.length === 0) return []
            if (sample.response === undefined) this.store.appendToolCalls(projectId, agentId, stepId, toolCalls)
            return materializeCalls(this.#callHost, projectId, agent, stepId, sample)
          })
          if (sample.tools.length === 0) {
            this.store.finishStep(projectId, stepId, 'success')
            break
          }
          for (const callId of callIds) {
            const call = this.store.getCall(projectId, callId)
            if (call.state === 'WAITING' && call.wait_reason === 'user_input') this.events.emit(projectId, this.store.stateRevision(), 'attention.required', { code: 'CALL_WAITING_USER', entity_type: 'call', entity_id: callId, agent_id: agentId })
          }
          await executePartitions(this.#callHost, projectId, callIds, sample, signal)
          this.store.yieldResults(projectId, agentId, callIds)
          if (stepCount + 1 >= MAX_STEPS_PER_RUN) {
            this.store.finishStep(projectId, stepId, 'failed', 'STEP_LIMIT_EXCEEDED')
            break
          }
          stepId = requireString(this.store.continueRun(projectId, stepId).id)
        }
        const run = this.store.getRun(projectId, requireString(claimed.run.id))
        if (run.state === 'RUNNING' || run.state === 'WAITING') this.store.finishStep(projectId, stepId, 'failed', 'STEP_LIMIT_EXCEEDED')
      } catch (error) {
        if (errorCode(error) === 'COMPACTION_FAILED') {
          for (const pending of [...consumedPending].reverse()) this.store.restorePending(projectId, pending)
        }
        const step = this.store.getStep(projectId, stepId)
        if (step.state !== 'TERMINAL') {
          this.store.finishStep(projectId, stepId, signal.aborted ? 'cancelled' : 'failed', errorCode(error), errorReason(error))
        }
        if (signal.aborted) return
      }
    }
  }

  async #sample(projectId: string, agent: Document, stepId: string, prepared: PreparedContext, configSnapshot: ConfigSnapshot, signal: AbortSignal, consumedPending: Document[], shells: StepShells | undefined, reactiveCompacted = false): Promise<Sample> {
    const agentId = requireString(agent.id)
    const role = agent.parent_agent_id === null ? configSnapshot.config.roles.agent : configSnapshot.config.roles.subagent
    const sideQuestion = this.store.isSideQuestion(projectId, agentId)
    const candidates = modelCandidates(requireString(agent.model), role.providerRouting)
    const initialCapabilities = sideQuestion ? [] : this.store.listCapabilities(projectId, agentId)
    const executableTools = sideQuestion ? [] : buildModelTools(initialCapabilities, this.registry, true)
    const manifestTools = sideQuestion ? [] : programTools(
      selectNativeTools(buildModelTools(initialCapabilities, this.registry, false), this.registry, configSnapshot.config, this.#authorizeModel(projectId, stepId)),
      executableTools
    )
    let workingSource = prepared.source
    const pendingEdits = new Map(prepared.edits.map(edit => [edit.id, edit]))
    let projectionDecisions = [...prepared.decisions]
    const preparedByModel = new Map<string, PreparedContext>()
    const compiledByModel = new Map<string, ReturnType<typeof compileModelRequest>>()
    let published: PreparedContext | undefined
    const retries = new ModelRetryBudget()
    let lastError: unknown
    for (const model of candidates) {
      if (!await retries.enter(model, signal)) continue
      this.#authorizeModel(projectId, stepId)
      this.#checkStepShells(projectId, agentId, stepId, shells)
      const pending = this.store.consumePendingForStep(projectId, stepId)
      if (pending.length > 0) {
        consumedPending.push(...pending)
        workingSource = this.context.captureForStep(projectId, agentId, shells?.catalog)
        pendingEdits.clear()
        projectionDecisions = []
        preparedByModel.clear()
        compiledByModel.clear()
      }
      const currentCapabilities = this.store.listCapabilities(projectId, agentId)
      const currentlyLoaded = new Set(currentCapabilities.filter((entry) => entry.loaded === true).map((entry) => entry.capability_id))
      if (prepared.source.capabilities.some((entry) => entry.loaded === true && !currentlyLoaded.has(entry.capability_id))) fail('CAPABILITY_MANIFEST_CHANGED', 409, 'A capability was revoked while preparing or retrying the request.')
      const resolved = this.gateway.resolve(model, configSnapshot.config)
      const web = resolveWebSearch(configSnapshot.config, model)
      const searchPolicy = currentCapabilities.find(entry => entry.capability_id === 'web_search')?.policy
      const nativeWebSearch = !sideQuestion && authorizeNativeSearch(configSnapshot.config, model, searchPolicy)
      if (nativeWebSearch) this.#authorizeModel(projectId, stepId, undefined, 'network.use')
      const tools = manifestTools.map(withExecutionOptions)
      const reasoningEffort = resolveReasoningEffort(configSnapshot.config, model, requireString(agent.model_reasoning_effort))
      const requestFrame = buildRequestFrame({
        tools: providerToolDefinitions(tools) as unknown as Json,
        reasoningEffort,
        maxOutputTokens: resolved.maxOutputTokens,
        profileId: resolved.profile.id,
        profileVersion: resolved.profile.value.version,
        nativeWebSearch
      })
      let candidateContext = preparedByModel.get(model)
      if (candidateContext === undefined) {
        const evaluated = this.context.previewSource(
          workingSource,
          configSnapshot.config,
          resolved.contextWindowTokens,
          resolved.profile,
          requestFrame,
          projectId,
          model
        )
        for (const edit of evaluated.edits) pendingEdits.set(edit.id, edit)
        projectionDecisions = [...projectionDecisions, ...evaluated.decisions]
        candidateContext = {
          ...evaluated,
          edits: [...pendingEdits.values()],
          decisions: projectionDecisions
        }
        workingSource = candidateContext.source
        preparedByModel.set(model, candidateContext)
      }
      if (!reactiveCompacted && candidateContext.estimate.expected >= compactionThreshold(configSnapshot.config, model, resolved.contextWindowTokens)) {
        await this.#compact(projectId, agentId, stepId, candidateContext, configSnapshot, signal)
        const nextModel = this.gateway.resolve(requireString(agent.model), configSnapshot.config)
        const next = this.context.previewSource(this.context.captureForStep(projectId, agentId, shells?.catalog), configSnapshot.config, nextModel.contextWindowTokens, nextModel.profile, undefined, projectId)
        return this.#sample(projectId, agent, stepId, next, configSnapshot, signal, consumedPending, shells, true)
      }
      const messages = candidateContext.messages
      assertContextBoundaries(messages, { unsettledItemIds: candidateContext.source.unsettledItemIds ?? [] })
      if (published !== candidateContext) {
        this.context.publish(projectId, candidateContext, requestFrame)
        published = candidateContext
      }
      const request = {
        cacheIdentity: agentId,
        model,
        messages,
        tools,
        ...(sideQuestion ? { toolChoice: 'none' as const } : {}),
        reasoningEffort,
        nativeWebSearch,
        signal
      } as const
      const previous = this.store.modelAttemptInputs(projectId, agentId, model)
      const compiled = compiledByModel.get(model) ?? compileModelRequest(request, configSnapshot.config, previous)
      compiledByModel.set(model, compiled)
      const attempt = prepareModelAttempt(this.store, projectId, {
        kind: 'agent', agentId, stepId, context: candidateContext, compiled,
        snapshot: configSnapshot, profile: resolved.profile, previousPreparation: previous.preparation,
        tools: executableTools, web
      })
      const attemptId = attempt.id
      const step = this.store.getStep(projectId, stepId)
      const runId = requireString(step.run_id)
      let streamSequence = 0
      const stream = (deltaType: 'text' | 'thinking' | 'tool', detail: Readonly<Record<string, Json>>): void => {
        this.events.emit(projectId, this.store.stateRevision(), 'stream.delta', {
          project_id: projectId,
          task_id: requireString(agent.task_id),
          session_id: requireString(agent.session_id),
          agent_id: agentId,
          run_id: runId,
          step_id: stepId,
          attempt_id: attemptId,
          stream_sequence: ++streamSequence,
          delta_type: deltaType,
          ...detail
        })
      }
      const recording = attempt.start()
      let text = ''
      let response: ModelResponse | undefined
      let ended = false
      const toolBlocks: ToolBlock[] = []
      try {
        this.#authorizeModel(projectId, stepId)
        if (nativeWebSearch) this.#authorizeModel(projectId, stepId, undefined, 'network.use')
        this.#checkStepShells(projectId, agentId, stepId, shells)
        for await (const event of this.gateway.stream(request, configSnapshot.config, compiled)) {
          signal.throwIfAborted()
          this.#authorizeModel(projectId, stepId)
          if (nativeWebSearch) this.#authorizeModel(projectId, stepId, undefined, 'network.use')
          if (sideQuestion && (event.type === 'toolStart' || event.type === 'tool' || event.type === 'toolResult' || event.type === 'webSource')) {
            fail('SIDE_QUESTION_TOOL_FORBIDDEN', 502, 'The Provider returned a tool action for a side question.')
          }
          if (sideQuestion && event.type === 'response' && (event.response.content.some(part => part.type === 'tool-call') || (event.response.sources?.length ?? 0) > 0)) {
            fail('SIDE_QUESTION_TOOL_FORBIDDEN', 502, 'The Provider returned a tool action for a side question.')
          }
          recording.observe(event)
          if (event.type === 'text') {
            text += event.text
            stream('text', { text: event.text })
          } else if (event.type === 'thinking') {
            stream('thinking', { text: event.text })
          } else if (event.type === 'toolStart') {
            if (event.providerExecuted !== true) this.store.recordToolOrdinal(projectId, attemptId, event.ordinal, event.id, false)
            stream('tool', { provider_call_id: event.id, capability_id: event.name, phase: 'start', call_ordinal: event.ordinal, provider_executed: event.providerExecuted === true })
          } else if (event.type === 'tool') {
            if (event.providerExecuted !== true) {
              this.store.recordToolOrdinal(projectId, attemptId, event.ordinal, event.id, true)
              toolBlocks.push({ ordinal: event.ordinal, providerId: event.id, name: event.name, arguments: event.arguments })
            }
            stream('tool', { provider_call_id: event.id, capability_id: event.name, phase: 'complete', call_ordinal: event.ordinal, provider_executed: event.providerExecuted === true })
          } else if (event.type === 'toolResult' && event.providerExecuted === true) {
            stream('tool', { provider_call_id: event.id, capability_id: event.name, phase: event.failed === true ? 'failed' : 'result', call_ordinal: event.ordinal, provider_executed: true })
          } else if (event.type === 'webSource') {
            stream('tool', { phase: 'source', source_id: event.id, url: event.url, title: event.title, provider_executed: true })
          } else if (event.type === 'response') {
            response = event.response
          } else if (event.type === 'end') {
            if (event.reason !== 'stop' && event.reason !== 'tool-calls') fail('MODEL_RESPONSE_INCOMPLETE', 502, `Model response did not complete: ${event.reason}.`)
            ended = true
          }
        }
        signal.throwIfAborted()
        if (!ended) fail('MODEL_RESPONSE_INCOMPLETE', 502, 'Model stream ended without a completed response.')
        recording.succeed()
        return { attemptId, text, nativeCapabilities: manifestTools.map((entry) => entry.id), tools: toolBlocks.sort((left, right) => left.ordinal - right.ordinal), ...(response === undefined ? {} : { response }) }
      } catch (error) {
        lastError = error
        recording.fail(signal.aborted, errorCode(error))
        if (recording.contentStarted || signal.aborted) throw error
        if (!reactiveCompacted && isContextLimitError(error)) {
          await this.#compact(projectId, agentId, stepId, candidateContext, configSnapshot, signal)
          const nextModel = this.gateway.resolve(requireString(agent.model), configSnapshot.config)
          const next = this.context.previewSource(this.context.captureForStep(projectId, agentId, shells?.catalog), configSnapshot.config, nextModel.contextWindowTokens, nextModel.profile, undefined, projectId)
          return this.#sample(projectId, agent, stepId, next, configSnapshot, signal, consumedPending, shells, true)
        }
        retries.failed(model, error)
      }
    }
    throw asError(lastError ?? new Error('All model routes failed.'))
  }

  async #stepShells(projectId: string, agentId: string, stepId: string, signal: AbortSignal): Promise<StepShells | undefined> {
    if (!this.discoverShells || this.store.isSideQuestion(projectId, agentId)) return
    const capabilities = this.store.listCapabilities(projectId, agentId)
    const assignment = capabilities.find(entry => entry.capability_id === 'terminal_command_run')
    if (assignment?.loaded !== true || !this.registry.available('terminal_command_run') || !['ask', 'auto_approve', 'full_access'].includes(requireString(assignment.policy))) return
    const allTools = buildModelTools(capabilities, this.registry, false)
    const native = selectNativeTools(allTools, this.registry, this.config.current.config)
    if (!native.some(tool => tool.id === 'terminal_command_run') && !buildModelTools(capabilities, this.registry, true).some(tool => tool.id === 'programmatic_tool_run')) return
    const authority = this.#authorizeModel(projectId, stepId)
    if (!authority || (assignment.policy === 'full_access' && !authorityAllows(authority, 'host.full_access', projectId)) || !authorityAllows(authority, 'project.read', projectId) || !authorityAllows(authority, 'process.execute', projectId)) return
    const workspace = this.store.defaultWorkspace(projectId)
    const catalog = await this.discoverShells(projectId, workspace, authority, signal)
    signal.throwIfAborted()
    return { workspaceId: requireString(workspace.id), executorId: requireString(workspace.executor_id), revision: Number(workspace.revision), catalog }
  }

  #checkStepShells(projectId: string, agentId: string, stepId: string, shells: StepShells | undefined): void {
    if (!shells) return
    this.#authorizeModel(projectId, stepId, undefined, 'project.read')
    this.#authorizeModel(projectId, stepId, undefined, 'process.execute')
    const assignment = this.store.getCapabilityAssignment(projectId, agentId, 'terminal_command_run')
    if (assignment.policy === 'full_access') this.#authorizeModel(projectId, stepId, undefined, 'host.full_access')
    if (assignment.loaded !== true || !['ask', 'auto_approve', 'full_access'].includes(requireString(assignment.policy))) fail('CAPABILITY_MANIFEST_CHANGED', 409, 'Shell access changed during the model step.')
    const workspace = this.store.defaultWorkspace(projectId)
    if (workspace.id !== shells.workspaceId || workspace.executor_id !== shells.executorId || workspace.revision !== shells.revision) fail('WORKSPACE_CHANGED', 409, 'The command Workspace changed during the model step.')
  }

  async #compact(projectId: string, agentId: string, stepId: string | null, prepared: PreparedContext, configSnapshot: ConfigSnapshot, signal: AbortSignal, focus?: string, authorization?: RunAuthority,
    { idleClaimRevision, preemptible = false }: { idleClaimRevision?: number; preemptible?: boolean } = {}): Promise<Document> {
    if (this.#closed) fail('RUNTIME_UNAVAILABLE', 503, 'Agent Runtime is closing.')
    const key = `${projectId}:${agentId}`
    if (this.#compactions.has(key)) fail('COMPACTION_IN_PROGRESS', 409, 'Compaction is already running for this Agent.')
    const controller = new AbortController()
    const finished = Promise.withResolvers<undefined>()
    this.#compactions.set(key, { controller, finished: finished.promise, preemptible, idle: idleClaimRevision !== undefined,
      ...(authorization === undefined ? {} : { clientId: authorization.clientId }) })
    const compactionSignal = AbortSignal.any([signal, controller.signal])
    try {
      compactionSignal.throwIfAborted()
      if (idleClaimRevision !== undefined) {
        await waitForFlush(this.store.flushEventLog(), compactionSignal)
        compactionSignal.throwIfAborted()
        this.#authorizeModel(projectId, stepId, authorization)
        this.store.assertIdleCompactionClaim(projectId, agentId, idleClaimRevision, prepared.sourceRevision, Number(prepared.source.agent.revision))
      }
      const range = compactionRange(prepared)
      const summary = await summarizeForCompaction(this.#compactionHost, projectId, agentId, stepId, prepared, range.messages, configSnapshot, compactionSignal, focus, authorization, idleClaimRevision)
      compactionSignal.throwIfAborted()
      this.#authorizeModel(projectId, stepId, authorization)
      const result = this.store.compactContext(projectId, agentId, summary, range.ids, prepared.sourceRevision, focus, Number(prepared.source.agent.revision))
      const selected = this.gateway.resolve(requireString(prepared.source.agent.model), configSnapshot.config)
      this.context.prepare(projectId, agentId, configSnapshot.config, selected.contextWindowTokens, selected.profile)
      return result
    } finally {
      this.#compactions.delete(key)
      finished.resolve(undefined)
    }
  }

  #authorizeModel(projectId: string, stepId: string | null, authorization?: RunAuthority, permission: AccessPermission = 'run.start'): RunAuthority | undefined {
    const authority = stepId === null ? authorization : this.store.stepAuthority(projectId, stepId)
    if (this.authorize === undefined) return authority
    if (authority === undefined) fail('AUTHORITY_REQUIRED', 403, 'This Run has no originating authorization. Submit new input from an authenticated client.')
    return this.authorize(authority, permission, projectId)
  }

  #terminateCurrent(projectId: string, agentId: string, error: unknown): void {
    const runs = this.store.listRuns(projectId, agentId, { limit: 1 }).items
    const run = runs[0]
    if (run === undefined || run.state === 'TERMINAL') return
    const steps = this.store.listSteps(projectId, requireString(run.id), { limit: 1 }).items
    const step = steps[0]
    if (step !== undefined && step.state !== 'TERMINAL') this.store.finishStep(projectId, requireString(step.id), 'failed', errorCode(error))
    else if (run.state === 'READY') this.store.rejectReadyRun(projectId, requireString(run.id), errorCode(error), errorReason(error) ?? errorCode(error))
  }
}
