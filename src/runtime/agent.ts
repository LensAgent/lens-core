import { schemaFailureContent } from './tool-schema-errors.js'
import { performance } from 'node:perf_hooks'
import { assertContextBoundaries } from '../core/context-boundaries.js'
import { runLocalProgram } from './ptc.js'
import { jsonValue } from '../core/codec.js'
import { fail, LensError, type EffectScope, type Json, type ModelMessage, type ModelResponse, type ModelStreamEvent, type ModelTool, type ModelToolBridgeInput, type CapabilityInvocation, type CapabilityOutput, type Policy } from '../core/domain.js'
import type { ConfigRuntime, ConfigSnapshot } from '../config/runtime.js'
import type { Document, IngressCommand, Store } from '../store/store.js'
import type { CallRuntime } from './calls.js'
import type { CapabilityRegistry } from './capabilities.js'
import { claimsConflict, type ResourceClaim } from './capabilities.js'
import { authorizeNativeSearch, resolveWebSearch } from './web-settings.js'
import type { ContextEngine } from './context.js'
import { type PreparedContext } from './context.js'
import { compileModelRequest, providerToolDefinitions, type AiModelGateway } from './model.js'
import { isImageMediaType } from './images.js'
import { decidePolicy, policyPrompt } from './policy.js'
import { reviewFailure, type AutoReviewer } from './review.js'
import { compareCachePrefix, record } from './cache.js'
import { resolveReasoningEffort } from './profile.js'
import { estimateRequest, estimateTokens } from './tokenizer.js'
import { deriveCompactionPromptSources, derivePreparationDiagnostics, derivePromptSources } from './diagnostics.js'
import { compactionRange, compactionThreshold } from './compaction.js'
import type { EventBus } from './events.js'
import { ModelRetryBudget } from './model-retry.js'
import { buildRequestFrame } from './request-frame.js'
import { compactionInstruction, userSystemMessages } from './prompt-settings.js'
import { authorityAllows, type AccessPermission, type AuthorityValidator, type RunAuthority } from '../contracts/authorization.js'

interface ToolBlock {
  readonly ordinal: number
  readonly providerId: string
  readonly name: string
  readonly arguments: Json
}

export type ShellDiscovery = (projectId: string, workspace: Document, authority: RunAuthority, signal: AbortSignal) => Promise<Json>

interface StepShells {
  readonly workspaceId: string
  readonly executorId: string
  readonly revision: number
  readonly catalog: Json
}

interface Sample {
  readonly attemptId: string
  readonly nativeCapabilities: readonly string[]
  readonly text: string
  readonly tools: readonly ToolBlock[]
  readonly response?: ModelResponse
}

interface PtcState {
  readonly attemptId: string
  readonly stepId: string
  readonly agent: Document
  readonly capabilityIds: readonly string[]
  readonly maxToolCalls: number
  readonly providerCalls: Map<string, string>
  readonly rootCallIds: Set<string>
  authorization?: RunAuthority
  nestedCount: number
}

export interface SubagentCreateInput {
  readonly parentAgentId: string
  readonly name: string
  readonly forkContext: 'full' | 'compact' | 'none'
  readonly model?: string
  readonly modelReasoningEffort?: string
  readonly initialPrompt?: string
  readonly initialMessage?: string
  readonly compactFocus?: string
  readonly ingress?: IngressCommand
  readonly authorization?: RunAuthority
}

export class AgentRuntime {
  readonly #controllers = new Map<string, AbortController>()
  readonly #running = new Map<string, Promise<void>>()
  readonly #compactions = new Map<string, { readonly controller: AbortController; readonly finished: Promise<void>; readonly preemptible: boolean; readonly idle: boolean; readonly clientId?: string }>()
  readonly #wakeRequested = new Set<string>()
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
  ) {}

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
      if (compaction?.preemptible === true) await compaction.finished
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

  cancel(projectId: string, agentId: string): void {
    for (const callId of this.store.activeCallIds(projectId, agentId)) {
      const call = this.store.getCall(projectId, callId)
      if (call.state !== 'TERMINAL') this.calls.cancel(projectId, callId)
    }
    this.store.cancelAgent(projectId, agentId)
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
    const selected = this.gateway.resolve(string(agent.model), snapshot.config)
    const prepared = this.context.prepare(projectId, agentId, snapshot.config, selected.contextWindowTokens, selected.profile)
    return this.#compact(projectId, agentId, null, prepared, snapshot, signal, focus, authorization)
  }

  async compactFromTool(projectId: string, agentId: string, focus: string | undefined, signal: AbortSignal, authorization?: RunAuthority): Promise<Document> {
    this.#authorizeModel(projectId, null, authorization)
    if (this.#compactions.has(`${projectId}:${agentId}`)) fail('COMPACTION_IN_PROGRESS', 409, 'Compaction is already running for this Agent.')
    const agent = this.store.getAgent(projectId, agentId)
    const snapshot = this.config.current
    const selected = this.gateway.resolve(string(agent.model), snapshot.config)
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
    const selected = this.gateway.resolve(string(agent.model), snapshot.config)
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
    let errorCode: string | null = null
    try {
      await this.#compact(projectId, agentId, null, prepared, snapshot, signal, undefined, authorization, { idleClaimRevision: claim.revision })
    } catch (error) {
      errorCode = error instanceof LensError ? error.code : 'IDLE_COMPACTION_FAILED'
      outcome = ['COMPACTION_SUPERSEDED', 'IDLE_COMPACTION_DISABLED', 'IDLE_COMPACTION_STALE'].includes(errorCode) ? 'superseded' : 'failed'
    } finally {
      const latest = this.store.latestModelAttempt(projectId, agentId, 'compaction')
      const attemptId = latest !== null && latest.id !== previousAttempt?.id && latest.context_revision === prepared.sourceRevision
        && typeof latest.created_at === 'string' && latest.created_at >= claim.last_started_at && typeof latest.id === 'string' ? latest.id : null
      this.store.finishIdleCompaction(projectId, agentId, claim.revision, outcome, errorCode, attemptId)
    }
  }

  async createSubagent(projectId: string, input: SubagentCreateInput, signal: AbortSignal): Promise<Document> {
    const parent = this.store.getAgent(projectId, input.parentAgentId)
    let authorization = this.store.inheritAgentAuthority(projectId, input.parentAgentId, input.authorization ?? input.ingress?.authorization)
    authorization = this.#authorizeModel(projectId, null, authorization)
    if (input.ingress === undefined || this.store.ingressReplay(input.ingress) === null) {
      this.store.assertSubagentDepth(projectId, input.parentAgentId)
    }
    const snapshot = this.config.current
    const role = snapshot.config.roles.subagent
    const model = input.model ?? role.model
    const modelReasoningEffort = input.modelReasoningEffort ?? role.modelReasoningEffort
    if (model === null || modelReasoningEffort === null || role.policyPreset === null) fail('CONFIG_INVALID', 503, 'The subagent role is incomplete.')
    const selected = this.gateway.resolve(model, snapshot.config)
    resolveReasoningEffort(snapshot.config, model, modelReasoningEffort)
    const policies = snapshot.config.policyPresets[role.policyPreset]?.capabilities
    if (policies === undefined) fail('POLICY_PRESET_MISSING', 409, 'The Subagent Policy preset does not exist.')
    const capabilityIds = [...new Set([
      ...this.registry.list().filter((definition) => definition.defaultAssignment === 'all_new_agents').map((definition) => definition.id),
      ...role.capabilities
    ])].filter(capabilityId => !this.store.isSkillDisabled(projectId, capabilityId))
    let compactSummary: string | undefined
    let compactCoveredItemIds: readonly string[] | undefined
    let compactRetainedItemIds: readonly string[] | undefined
    let forkContext = input.forkContext
    if (input.forkContext === 'compact') {
      const parentModel = this.gateway.resolve(string(parent.model), snapshot.config)
      const prepared = this.context.prepareSource(this.store.contextSource(projectId, input.parentAgentId, true), snapshot.config, parentModel.contextWindowTokens, parentModel.profile)
      try {
        const range = compactionRange(prepared)
        compactCoveredItemIds = range.ids
        const covered = new Set(range.ids)
        compactRetainedItemIds = prepared.fullMessages.flatMap((message) => message.contextItemId !== undefined && !covered.has(message.contextItemId) ? [message.contextItemId] : [])
        compactSummary = await this.#summarize(projectId, input.parentAgentId, null, prepared, range.messages, snapshot, signal, input.compactFocus, authorization)
      } catch (error) {
        if (code(error) !== 'COMPACTION_NOT_NEEDED') throw error
        forkContext = 'full'
      }
    }
    signal.throwIfAborted()
    authorization = this.#authorizeModel(projectId, null, this.store.inheritAgentAuthority(projectId, input.parentAgentId, authorization))
    const created = this.store.createSubagent(projectId, input.parentAgentId, {
      name: input.name,
      model,
      modelReasoningEffort,
      policyPreset: role.policyPreset,
      capabilities: Object.fromEntries(capabilityIds.map((capabilityId) => {
        const definition = this.registry.get(capabilityId)
        return [capabilityId, policies[capabilityId] ?? (definition.effect === 'read_only' ? 'read_only' : 'ask')]
      })),
      loadedCapabilities: capabilityIds.filter((capabilityId) => this.registry.get(capabilityId).loadMode === 'eager'),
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

  async #runAvailable(projectId: string, agentId: string, signal: AbortSignal): Promise<void> {
    for (;;) {
      const claimed = this.store.claimRun(projectId, agentId)
      if (claimed === null) return
      let stepId = string(claimed.step.id)
      const consumedPending: Document[] = []
      try {
        for (let stepCount = 0; stepCount < 64; stepCount += 1) {
          signal.throwIfAborted()
          this.#authorizeModel(projectId, stepId)
          await this.refreshCapabilities()
          signal.throwIfAborted()
          consumedPending.push(...this.store.consumePendingForStep(projectId, stepId))
          const agent = this.store.getAgent(projectId, agentId)
          const configSnapshot = this.config.current
          const modelReference = string(agent.model)
          const resolved = this.gateway.resolve(modelReference, configSnapshot.config)
          const shells = await this.#stepShells(projectId, agentId, stepId, signal)
          this.#checkStepShells(projectId, agentId, stepId, shells)
          let prepared = this.context.previewSource(this.context.captureForStep(projectId, agentId, shells?.catalog), configSnapshot.config, resolved.contextWindowTokens, resolved.profile, undefined, projectId)
          if (prepared.estimate.expected >= compactionThreshold(configSnapshot.config, modelReference, resolved.contextWindowTokens) || prepared.estimate.safe > inputLimit(configSnapshot, resolved.contextWindowTokens)) {
            await this.#compact(projectId, agentId, stepId, prepared, configSnapshot, signal)
            prepared = this.context.previewSource(this.context.captureForStep(projectId, agentId, shells?.catalog), configSnapshot.config, resolved.contextWindowTokens, resolved.profile, undefined, projectId)
            if (prepared.estimate.safe > inputLimit(configSnapshot, resolved.contextWindowTokens)) fail('CONTEXT_TOO_LARGE', 413, 'Context remains over the model input limit after Compaction.')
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
            return this.#materializeCalls(projectId, agent, stepId, sample)
          })
          if (sample.tools.length === 0) {
            this.store.finishStep(projectId, stepId, 'success')
            break
          }
          for (const callId of callIds) {
            const call = this.store.getCall(projectId, callId)
            if (call.state === 'WAITING' && call.wait_reason === 'policy_review') await this.#reviewCall(projectId, call, signal)
            if (call.state === 'WAITING' && call.wait_reason === 'user_input') this.events.emit(projectId, this.store.stateRevision(), 'attention.required', { code: 'CALL_WAITING_USER', entity_type: 'call', entity_id: callId, agent_id: agentId })
          }
          await this.#executePartitions(projectId, callIds, signal)
          this.store.yieldResults(projectId, agentId, callIds)
          stepId = string(this.store.continueRun(projectId, stepId).id)
        }
        const run = this.store.getRun(projectId, string(claimed.run.id))
        if (run.state === 'RUNNING' || run.state === 'WAITING') this.store.finishStep(projectId, stepId, 'failed', 'STEP_LIMIT_EXCEEDED')
      } catch (error) {
        if (code(error) === 'COMPACTION_FAILED') {
          for (const pending of [...consumedPending].reverse()) this.store.restorePending(projectId, pending)
        }
        const step = this.store.getStep(projectId, stepId)
        if (step.state !== 'TERMINAL') {
          this.store.finishStep(projectId, stepId, signal.aborted ? 'cancelled' : 'failed', code(error), reason(error))
        }
        if (signal.aborted) return
      }
    }
  }

  async #sample(projectId: string, agent: Document, stepId: string, prepared: PreparedContext, configSnapshot: ConfigSnapshot, signal: AbortSignal, consumedPending: Document[], shells: StepShells | undefined, reactiveCompacted = false): Promise<Sample> {
    const role = agent.parent_agent_id === null ? configSnapshot.config.roles.agent : configSnapshot.config.roles.subagent
    const sideQuestion = this.store.isSideQuestion(projectId, string(agent.id))
    const primary = string(agent.model)
    const candidates = [
      ...Array.from({ length: role.providerRouting.retryMaxAttempts }, () => primary),
      ...role.providerRouting.fallback
    ]
    const executableTools = sideQuestion ? [] : this.#modelTools(projectId, string(agent.id))
    const manifestTools = sideQuestion ? [] : this.#nativeTools(this.#modelTools(projectId, string(agent.id), false), configSnapshot.config)
    let workingSource = prepared.source
    const preparedByModel = new Map<string, PreparedContext>()
    const compiledByModel = new Map<string, ReturnType<typeof compileModelRequest>>()
    const pendingEdits = new Map(prepared.edits.map(edit => [edit.id, edit]))
    let projectionDecisions = [...prepared.decisions]
    let published: PreparedContext | undefined
    const retries = new ModelRetryBudget()
    let lastError: unknown
    for (const model of candidates) {
      if (!await retries.enter(model, signal)) continue
      this.#authorizeModel(projectId, stepId)
      this.#checkStepShells(projectId, string(agent.id), stepId, shells)
      const pending = this.store.consumePendingForStep(projectId, stepId)
      if (pending.length > 0) {
        consumedPending.push(...pending)
        workingSource = this.context.captureForStep(projectId, string(agent.id), shells?.catalog)
        preparedByModel.clear()
        compiledByModel.clear()
        pendingEdits.clear()
        projectionDecisions = []
      }
      const currentlyLoaded = new Set(this.store.listCapabilities(projectId, string(agent.id)).filter((entry) => entry.loaded === true).map((entry) => entry.capability_id))
      if (prepared.source.capabilities.some((entry) => entry.loaded === true && !currentlyLoaded.has(entry.capability_id))) fail('CAPABILITY_MANIFEST_CHANGED', 409, 'A capability was revoked while preparing or retrying the request.')
      const resolved = this.gateway.resolve(model, configSnapshot.config)
      const web = resolveWebSearch(configSnapshot.config, model)
      const searchPolicy = this.store.listCapabilities(projectId, string(agent.id)).find(entry => entry.capability_id === 'web_search')?.policy
      const nativeWebSearch = !sideQuestion && authorizeNativeSearch(configSnapshot.config, model, searchPolicy)
      if (nativeWebSearch) this.#authorizeModel(projectId, stepId, undefined, 'network.use')
      const tools = manifestTools
      const reasoningEffort = resolveReasoningEffort(configSnapshot.config, model, string(agent.model_reasoning_effort))
      const maximumOutputTokens = configSnapshot.config.contextBudget?.outputReserveTokens ?? 4096
      const requestFrame = buildRequestFrame({
        tools: providerToolDefinitions(tools) as unknown as Json,
        reasoningEffort,
        maxOutputTokens: maximumOutputTokens,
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
        projectionDecisions.push(...evaluated.decisions)
        candidateContext = { ...evaluated, edits: [...pendingEdits.values()], decisions: [...projectionDecisions] }
        preparedByModel.set(model, candidateContext)
      }
      workingSource = candidateContext.source
      if ((!reactiveCompacted && candidateContext.estimate.expected >= compactionThreshold(configSnapshot.config, model, resolved.contextWindowTokens)) || candidateContext.estimate.safe > inputLimit(configSnapshot, resolved.contextWindowTokens)) {
        lastError = new Error(`Context exceeds the input limit for ${model}.`)
        if (!reactiveCompacted) {
          await this.#compact(projectId, string(agent.id), stepId, candidateContext, configSnapshot, signal)
          const nextModel = this.gateway.resolve(string(agent.model), configSnapshot.config)
          const next = this.context.previewSource(this.context.captureForStep(projectId, string(agent.id), shells?.catalog), configSnapshot.config, nextModel.contextWindowTokens, nextModel.profile, undefined, projectId)
          return this.#sample(projectId, agent, stepId, next, configSnapshot, signal, consumedPending, shells, true)
        }
        continue
      }
      const messages = candidateContext.messages
      assertContextBoundaries(messages, { unsettledItemIds: candidateContext.source.unsettledItemIds ?? [] })
      if (published !== candidateContext) {
        this.context.publish(projectId, candidateContext, requestFrame)
        published = candidateContext
      }
      const requestBase = {
        cacheIdentity: string(agent.id),
        model,
        messages,
        tools,
        ...(sideQuestion ? { toolChoice: 'none' as const } : {}),
        reasoningEffort,
        maxOutputTokens: maximumOutputTokens,
        nativeWebSearch,
        signal
      } as const
      const previous = this.store.modelAttemptInputs(projectId, string(agent.id), model)
      const compiled = compiledByModel.get(model) ?? compileModelRequest(requestBase, configSnapshot.config, previous)
      compiledByModel.set(model, compiled)
      const attempt = this.store.createAttempt(projectId, {
        agentId: string(agent.id),
        stepId,
        kind: 'agent',
        model,
        profileId: resolved.profile.id,
        profileDigest: resolved.profile.digest,
        profileVersion: resolved.profile.value.version,
        configDigest: configSnapshot.digest,
        contextRevision: candidateContext.sourceRevision,
        request: compiledRequest(compiled),
        preparation: {
          context_digest: candidateContext.digest,
          token_estimate: candidateContext.estimate as unknown as Json,
          projection_decisions: candidateContext.decisions as unknown as Json,
          prompt_sources: derivePromptSources(candidateContext, resolved.profile, compiled.cachePlan.historyIds, compiled.messages.map(message => message.role)),
          cache_plan: { ...compiled.cachePlan, ...compareCachePrefix(previous.preparation, compiled.cachePlan) } as unknown as Json,
          web_search: web,
          ...derivePreparationDiagnostics(candidateContext.source, configSnapshot.config)
        },
        capabilities: executableTools.map((entry) => ({ id: entry.id, schema: entry.inputSchema }))
      })
      const attemptId = string(attempt.id)
      for (const decision of candidateContext.decisions) {
        this.store.appendProjectionDecision(
          projectId,
          string(agent.id),
          attemptId,
          decision.stage,
          decision.sourceTokens,
          decision.projectedTokens,
          { context_digest: candidateContext.digest, token_estimate_version: candidateContext.estimate.version }
        )
      }
      const step = this.store.getStep(projectId, stepId)
      const runId = string(step.run_id)
      let streamSequence = 0
      const stream = (deltaType: 'text' | 'thinking' | 'tool', detail: Readonly<Record<string, Json>>): void => {
        this.events.emit(projectId, this.store.stateRevision(), 'stream.delta', {
          project_id: projectId,
          task_id: string(agent.task_id),
          session_id: string(agent.session_id),
          agent_id: string(agent.id),
          run_id: runId,
          step_id: stepId,
          attempt_id: attemptId,
          stream_sequence: ++streamSequence,
          delta_type: deltaType,
          ...detail
        })
      }
      const request = { ...requestBase, auditContext: { projectId, taskId: string(agent.task_id), agentId: string(agent.id), attemptId, purpose: 'agent' as const } }
      this.store.transitionAttempt(projectId, attemptId, 'PREPARED', 'RUNNING')
      let text = ''
      let response: ModelResponse | undefined
      let ended = false
      const toolBlocks: ToolBlock[] = []
      let usage: Json | null = null
      let contentStarted = false
      const observation = attemptObservation()
      try {
        this.#authorizeModel(projectId, stepId)
        if (nativeWebSearch) this.#authorizeModel(projectId, stepId, undefined, 'network.use')
        this.#checkStepShells(projectId, string(agent.id), stepId, shells)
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
          observation.observe(event)
          if (event.type === 'text') {
            contentStarted = true
            text += event.text
            stream('text', { text: event.text })
          } else if (event.type === 'thinking') {
            contentStarted = true
            stream('thinking', { text: event.text })
          } else if (event.type === 'toolStart') {
            contentStarted = true
            if (event.providerExecuted !== true) this.store.recordToolOrdinal(projectId, attemptId, event.ordinal, event.id, false)
            stream('tool', { provider_call_id: event.id, capability_id: event.name, phase: 'start', call_ordinal: event.ordinal, provider_executed: event.providerExecuted === true })
          } else if (event.type === 'tool') {
            contentStarted = true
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
          } else if (event.type === 'usage') {
            usage = { input_tokens: event.inputTokens, output_tokens: event.outputTokens,
              ...(event.cacheReadTokens === undefined ? {} : { cache_read_tokens: event.cacheReadTokens }),
              ...(event.cacheWriteTokens === undefined ? {} : { cache_write_tokens: event.cacheWriteTokens }),
              ...(event.uncachedInputTokens === undefined ? {} : { uncached_input_tokens: event.uncachedInputTokens }) }
          }
        }
        signal.throwIfAborted()
        if (!ended) fail('MODEL_RESPONSE_INCOMPLETE', 502, 'Model stream ended without a completed response.')
        this.store.transitionAttempt(projectId, attemptId, 'RUNNING', 'TERMINAL', 'success', usage, null, observation.finish())
        return { attemptId, text, nativeCapabilities: manifestTools.map((entry) => entry.id), tools: toolBlocks.sort((left, right) => left.ordinal - right.ordinal), ...(response === undefined ? {} : { response }) }
      } catch (error) {
        lastError = error
        if (this.store.getAttempt(projectId, attemptId).state === 'RUNNING') {
          this.store.transitionAttempt(projectId, attemptId, 'RUNNING', 'TERMINAL', signal.aborted ? 'cancelled' : 'failed', usage, code(error), observation.finish())
        }
        if (contentStarted || signal.aborted) throw error
        if (!reactiveCompacted && contextLimit(error)) {
           await this.#compact(projectId, string(agent.id), stepId, candidateContext, configSnapshot, signal)
           const nextModel = this.gateway.resolve(string(agent.model), configSnapshot.config)
           const next = this.context.previewSource(this.context.captureForStep(projectId, string(agent.id), shells?.catalog), configSnapshot.config, nextModel.contextWindowTokens, nextModel.profile, undefined, projectId)
           return this.#sample(projectId, agent, stepId, next, configSnapshot, signal, consumedPending, shells, true)
        }
        retries.failed(model, error)
      }
    }
    throw asError(lastError ?? new Error('All model routes failed.'))
  }

  async #stepShells(projectId: string, agentId: string, stepId: string, signal: AbortSignal): Promise<StepShells | undefined> {
    if (!this.discoverShells || this.store.isSideQuestion(projectId, agentId)) return
    const assignment = this.store.listCapabilities(projectId, agentId).find(entry => entry.capability_id === 'terminal_command_run')
    if (assignment?.loaded !== true || !this.registry.available('terminal_command_run') || !['ask', 'auto_approve', 'full_access'].includes(string(assignment.policy))) return
    const native = this.#nativeTools(this.#modelTools(projectId, agentId, false), this.config.current.config)
    if (!native.some(tool => tool.id === 'terminal_command_run') && !this.#modelTools(projectId, agentId).some(tool => tool.id === 'programmatic_tool_run')) return
    const authority = this.#authorizeModel(projectId, stepId)
    if (!authority || (assignment.policy === 'full_access' && !authorityAllows(authority, 'host.full_access', projectId)) || !authorityAllows(authority, 'project.read', projectId) || !authorityAllows(authority, 'process.execute', projectId)) return
    const workspace = this.store.defaultWorkspace(projectId)
    const catalog = await this.discoverShells(projectId, workspace, authority, signal)
    signal.throwIfAborted()
    return { workspaceId: string(workspace.id), executorId: string(workspace.executor_id), revision: Number(workspace.revision), catalog }
  }

  #checkStepShells(projectId: string, agentId: string, stepId: string, shells: StepShells | undefined): void {
    if (!shells) return
    this.#authorizeModel(projectId, stepId, undefined, 'project.read')
    this.#authorizeModel(projectId, stepId, undefined, 'process.execute')
    const assignment = this.store.getCapabilityAssignment(projectId, agentId, 'terminal_command_run')
    if (assignment.policy === 'full_access') this.#authorizeModel(projectId, stepId, undefined, 'host.full_access')
    if (assignment.loaded !== true || !['ask', 'auto_approve', 'full_access'].includes(string(assignment.policy))) fail('CAPABILITY_MANIFEST_CHANGED', 409, 'Shell access changed during the model step.')
    const workspace = this.store.defaultWorkspace(projectId)
    if (workspace.id !== shells.workspaceId || workspace.executor_id !== shells.executorId || workspace.revision !== shells.revision) fail('WORKSPACE_CHANGED', 409, 'The command Workspace changed during the model step.')
  }

  #nativeTools(tools: readonly ModelTool[], config: ConfigSnapshot['config']): readonly ModelTool[] {
    // Disclosure follows assignments, not loading. Discovery only extends the
    // next attempt's executable set and must not rewrite the native tool prefix.
    if (!tools.some((entry) => entry.id === 'programmatic_tool_run')) return tools
    const native = config.localPtc?.nativeCapabilities
    return tools.filter((entry) => entry.id === 'programmatic_tool_run' ||
      (native === undefined ? this.registry.get(entry.id).loadMode === 'eager' : native.includes(entry.id)))
  }

  #modelTools(projectId: string, agentId: string, loadedOnly = true): readonly ModelTool[] {
    return this.store.listCapabilities(projectId, agentId)
      .filter((entry) => !loadedOnly || entry.loaded === true)
      .filter((entry) => this.registry.available(string(entry.capability_id)))
      .flatMap((entry) => {
        const capabilityId = string(entry.capability_id)
        const definition = this.registry.find(capabilityId)
        if (definition === undefined) {
          if (capabilityId.startsWith('skill:')) return []
          fail('CAPABILITY_MANIFEST_CHANGED', 409, `Assigned capability ${capabilityId} is no longer registered.`)
        }
        return definition.kind === 'skill' ? null : {
          id: definition.id,
          description: definition.description,
          inputSchema: jsonValue(definition.inputSchema) as Readonly<Record<string, Json>>,
          ...(definition.outputSchema === undefined ? {} : { outputSchema: jsonValue(definition.outputSchema) as Readonly<Record<string, Json>> })
        }
      })
      .filter((entry): entry is ModelTool => entry !== null)
      .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  }

  #materializeCalls(projectId: string, agent: Document, stepId: string, sample: Sample): readonly string[] {
    const callIds: string[] = []
    let partitionId: string | null = null
    let partitionClaims: ResourceClaim[] = []
    const workspaceId = string(this.store.defaultWorkspace(projectId).id)
    const workspacePaths = strings(this.store.getWorkspace(projectId, workspaceId).paths)
    for (const block of sample.tools) {
      let assignment: Document
      let claims: readonly ResourceClaim[]
      let effect: EffectScope
      let policy: Policy
      let decision: ReturnType<typeof decidePolicy>
      try {
        if (!sample.nativeCapabilities.includes(block.name)) fail('CAPABILITY_NOT_LOADED', 403, `Capability ${block.name} is not in the native request manifest.`)
        assignment = this.store.getCapabilityAssignment(projectId, string(agent.id), block.name)
        if (assignment.loaded !== true) fail('CAPABILITY_NOT_LOADED', 403, `Capability ${block.name} is not loaded.`)
        effect = this.registry.effect(block.name, block.arguments)
        claims = this.registry.claims(block.name, { projectId, workspaceId, workspacePaths, arguments: block.arguments })
        policy = policyValue(assignment.policy)
        decision = decidePolicy(policy, effect)
      } catch (error) {
        const validationPartition = this.store.createPartition(projectId, stepId, 'serial')
        const call = this.store.createCall(projectId, {
          workspaceId,
          agentId: string(agent.id),
          stepId,
          attemptId: sample.attemptId,
          partitionId: string(validationPartition.id),
          source: 'llm',
          capabilityId: block.name,
          providerCallId: block.providerId,
          callOrdinal: block.ordinal,
          arguments: block.arguments,
          effect: 'full',
          state: 'QUEUED'
        })
        const callId = string(call.id)
        const errorCode = code(error)
        this.store.failQueuedCall(projectId, callId, errorCode, asError(error).message, schemaFailureContent(error) ?? { error_code: errorCode })
        callIds.push(callId)
        partitionId = null
        partitionClaims = []
        continue
      }
      const conflict = block.name === 'programmatic_tool_run' || partitionClaims.some((existing) => claimsConflict([existing], claims))
      if (partitionId === null || conflict) {
        const partition = this.store.createPartition(projectId, stepId, conflict ? 'serial' : 'parallel')
        partitionId = string(partition.id)
        partitionClaims = []
      }
      partitionClaims.push(...claims)
      const call = this.store.createCall(projectId, {
        workspaceId,
        agentId: string(agent.id),
        stepId,
        attemptId: sample.attemptId,
        partitionId,
        source: 'llm',
        capabilityId: block.name,
        providerCallId: block.providerId,
        callOrdinal: block.ordinal,
        arguments: block.arguments,
        ...(decision.state === 'WAITING' && !decision.autoReview ? { prompt: policyPrompt(block.name) } : {}),
        effect,
        policy,
        state: decision.state,
        ...(decision.waitReason === undefined ? {} : { waitReason: decision.waitReason })
      })
      const callId = string(call.id)
      callIds.push(callId)
      if (conflict) {
        partitionId = null
        partitionClaims = []
      }
    }
    return callIds
  }

  async #reviewCall(projectId: string, call: Document, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    const authorize = (): void => { this.#authorizeModel(projectId, string(call.step_id)) }
    authorize()
    const callId = string(call.id)
    const agentId = string(call.agent_id)
    const context = this.store.autoReviewContext(projectId, agentId)
    const snapshot = this.config.current
    const assignment = this.store.getCapabilityAssignment(projectId, agentId, string(call.capability_id))
    const runId = string(this.store.getStep(projectId, string(call.step_id)).run_id)
    const goal = string(this.store.getRunGoal(projectId, runId).content)
    const definition = this.registry.get(string(call.capability_id))
    const evidence = [...context.evidence, { capability_description: definition.description, input_schema: jsonValue(definition.inputSchema) }]
    let review = await this.reviewer.review(goal, call, signal, { ...context, evidence }, {
      projectId, taskId: string(this.store.getAgent(projectId, agentId).task_id), agentId, callId, purpose: 'auto-review'
    }, authorize).catch(() => {
      signal.throwIfAborted()
      return reviewFailure('AUTO_REVIEW_FAILED', 'Auto review could not complete; user approval is required.')
    })
    signal.throwIfAborted()
    authorize()
    const current = this.store.getCall(projectId, callId)
    if (current.state !== 'WAITING' || current.wait_reason !== 'policy_review' || current.revision !== call.revision) return
    const latest = this.store.autoReviewContext(projectId, agentId)
    const latestAssignment = this.store.listCapabilities(projectId, agentId).find(entry => entry.capability_id === call.capability_id)
    if (this.config.current !== snapshot || JSON.stringify(assignment) !== JSON.stringify(latestAssignment) ||
        JSON.stringify(context.authorization) !== JSON.stringify(latest.authorization) ||
        JSON.stringify(context.workspacePaths) !== JSON.stringify(latest.workspacePaths)) {
      review = reviewFailure('AUTO_REVIEW_CONTEXT_CHANGED', 'Authorization, workspace or policy changed during review; user approval is required.')
    }
    this.store.reviewCall(projectId, callId, review)
    if (review.status !== 'reviewed' || review.outcome !== 'allow') {
      this.events.emit(projectId, this.store.stateRevision(), 'attention.required', { code: 'CALL_REVIEW_REQUIRED', entity_type: 'call', entity_id: callId, agent_id: agentId })
    }
  }

  async #executePartitions(projectId: string, callIds: readonly string[], signal: AbortSignal): Promise<void> {
    const partitions: string[][] = []
    let currentId: string | null = null
    for (const callId of callIds) {
      const call = this.store.getCall(projectId, callId)
      const partitionId = string(call.partition_id)
      if (partitionId !== currentId) {
        partitions.push([])
        currentId = partitionId
      }
      partitions[partitions.length - 1]?.push(callId)
    }
    for (const partition of partitions) {
      for (const callId of partition) {
        if (this.store.getCall(projectId, callId).state === 'QUEUED') this.calls.dispatch(projectId, callId, signal)
      }
      await this.calls.waitAll(projectId, partition, signal)
    }
  }

  async executeProgram(invocation: CapabilityInvocation): Promise<CapabilityOutput> {
    if (invocation.agentId === null) fail('AGENT_REQUIRED', 409, 'Local PTC requires an Agent.')
    const root = this.store.getCall(invocation.projectId, invocation.callId)
    if (root.step_id === null || root.attempt_id === null) fail('PTC_CONTEXT_REQUIRED', 409, 'Local PTC requires an Agent model attempt.')
    const input = invocation.arguments
    if (!jsonObject(input) || typeof input.program !== 'string') fail('CALL_ARGUMENTS_INVALID', 400, 'program must be a string.')
    const attempt = this.store.getAttempt(invocation.projectId, string(root.attempt_id))
    const frozen = Array.isArray(attempt.capabilities) ? attempt.capabilities.filter(jsonObject).map((entry) => string(entry.capability_id)) : []
    const selected = input.capabilityIds === undefined ? frozen.filter((id) => id !== 'programmatic_tool_run') : strings(input.capabilityIds)
    if (selected.some((id) => id === 'programmatic_tool_run' || !frozen.includes(id))) fail('CAPABILITY_NOT_LOADED', 403, 'PTC capabilities must belong to the frozen model attempt.')
    const capabilityIds = selected.filter((id) => id !== 'programmatic_tool_run')
    const limits = this.config.current.config.localPtc
    const state: PtcState = {
      attemptId: string(root.attempt_id), stepId: string(root.step_id),
      agent: this.store.getAgent(invocation.projectId, invocation.agentId), capabilityIds,
      maxToolCalls: limits?.maxToolCalls ?? 32,
      ...(invocation.authorization === undefined ? {} : { authorization: invocation.authorization }),
      providerCalls: new Map([[invocation.callId, invocation.callId]]), rootCallIds: new Set([invocation.callId]), nestedCount: 0
    }
    const imageArtifacts = new Set<string>()
    try {
      const content = await runLocalProgram({
        program: input.program, language: input.language === 'typescript' ? 'typescript' : 'javascript',
        capabilityIds, timeoutMs: limits?.timeoutMs ?? 30000, maxToolCalls: state.maxToolCalls,
        signal: invocation.signal,
        waiting: {
          read: () => [...state.providerCalls.values()].some((id) => this.store.getCall(invocation.projectId, id).state === 'WAITING'),
          subscribe: (changed) => this.events.onProjectChange(invocation.projectId, changed)
        },
        execute: async (capabilityId, args, ordinal, signal) => {
          const result = await this.#executePtcNested(invocation.projectId, state, {
            capabilityId, arguments: args, ordinal, providerCallId: `${invocation.callId}:${ordinal}`, parentProviderCallId: invocation.callId
          }, signal)
          if (jsonObject(result) && Array.isArray(result.artifact_ids)) {
            for (const id of result.artifact_ids) {
              if (typeof id === 'string' && isImageMediaType(this.store.getArtifact(invocation.projectId, id).media_type)) imageArtifacts.add(id)
            }
          }
          return result
        }
      })
      return { content, artifactReferences: [...imageArtifacts] }
    } finally {
      for (const callId of state.providerCalls.values()) {
        if (callId !== invocation.callId && this.store.getCall(invocation.projectId, callId).state !== 'TERMINAL') this.calls.cancel(invocation.projectId, callId)
      }
    }
  }

  async #executePtcNested(projectId: string, state: PtcState, input: ModelToolBridgeInput, signal: AbortSignal): Promise<Json> {
    if (signal.aborted) return { error_code: 'CALL_CANCELLED' }
    if (input.parentProviderCallId === undefined) return { error_code: 'POLICY_REQUIRES_DIRECT_CALL' }
    if (input.capabilityId === 'programmatic_tool_run' || !state.capabilityIds.includes(input.capabilityId)) {
      return { error_code: 'CAPABILITY_NOT_LOADED' }
    }
    const parentCallId = state.providerCalls.get(input.parentProviderCallId)
    if (parentCallId === undefined || !state.rootCallIds.has(parentCallId) || this.store.getCall(projectId, parentCallId).state !== 'RUNNING') {
      return { error_code: 'CALL_STATE_CONFLICT' }
    }
    const authorization = this.#authorizeModel(projectId, null, state.authorization)
    if (authorization !== undefined) state.authorization = authorization
    const existing = state.providerCalls.get(input.providerCallId)
    if (existing !== undefined) return this.#ptcResult(projectId, existing, signal)
    if (state.nestedCount >= state.maxToolCalls) return { error_code: 'CALL_ARGUMENTS_INVALID', reason: 'PTC tool call limit exceeded.' }
    state.nestedCount += 1
    const partition = this.store.createPartition(projectId, state.stepId, 'serial')
    let definition: ReturnType<CapabilityRegistry['get']> | null = null
    let errorCode: string | null = null
    let errorMessage: string | null = null
    let failureContent: Readonly<Record<string, Json>> | undefined
    let effect: EffectScope = 'full'
    let policy: Policy | undefined
    let decision: ReturnType<typeof decidePolicy> | undefined
    try {
      definition = this.registry.get(input.capabilityId)
      const assignment = this.store.getCapabilityAssignment(projectId, string(state.agent.id), input.capabilityId)
      policy = policyValue(assignment.policy)
      if (assignment.loaded !== true) fail('CAPABILITY_NOT_LOADED', 403, `Capability ${input.capabilityId} is not loaded.`)
      const programWorkspaceId = string(this.store.defaultWorkspace(projectId).id)
      this.registry.claims(input.capabilityId, { projectId, workspaceId: programWorkspaceId, workspacePaths: strings(this.store.getWorkspace(projectId, programWorkspaceId).paths), arguments: input.arguments })
      effect = this.registry.effect(input.capabilityId, input.arguments)
      decision = decidePolicy(policy, effect)
    } catch (error) {
      errorCode = code(error)
      errorMessage = asError(error).message
      failureContent = schemaFailureContent(error)
    }
    const call = this.store.createCall(projectId, {
      workspaceId: string(this.store.defaultWorkspace(projectId).id),
      agentId: string(state.agent.id),
      stepId: state.stepId,
      attemptId: state.attemptId,
      partitionId: string(partition.id),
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
    const callId = string(call.id)
    state.providerCalls.set(input.providerCallId, callId)
    if (definition === null || errorCode !== null) {
      this.store.failQueuedCall(projectId, callId, errorCode ?? 'CAPABILITY_NOT_FOUND', errorMessage, failureContent ?? { error_code: errorCode ?? 'CAPABILITY_NOT_FOUND' })
    } else {
      if (decision?.state === 'WAITING' && !decision.autoReview) {
        this.events.emit(projectId, this.store.stateRevision(), 'attention.required', { code: 'CALL_WAITING_USER', entity_type: 'call', entity_id: callId, agent_id: state.agent.id ?? null })
      }
      if (decision?.autoReview === true) await this.#reviewCall(projectId, call, signal)
      if (this.store.getCall(projectId, callId).state === 'QUEUED') this.calls.dispatch(projectId, callId, signal)
    }
    return this.#ptcResult(projectId, callId, signal)
  }

  async #ptcResult(projectId: string, callId: string, signal: AbortSignal): Promise<Json> {
    await this.calls.waitAll(projectId, [callId], signal)
    signal.throwIfAborted()
    const call = this.store.getCall(projectId, callId)
    const result = call.result
    if (!jsonObject(result)) return { error_code: 'RESULT_NOT_FOUND' }
    const artifactIds = this.store.resultDocument(projectId, string(result.id)).artifact_ids
    return {
      outcome_unknown: call.outcome_unknown ?? false,
      outcome: result.outcome ?? 'failed',
      content: result.content ?? {},
      ...(Array.isArray(artifactIds) && artifactIds.length > 0 ? { artifact_ids: artifactIds } : {}),
      error_code: result.error_code ?? null,
      error_message: result.error_message ?? null
    }
  }

  async #compact(projectId: string, agentId: string, stepId: string | null, prepared: PreparedContext, configSnapshot: ConfigSnapshot, signal: AbortSignal, focus?: string, authorization?: RunAuthority,
    { idleClaimRevision, preemptible = stepId === null }: { idleClaimRevision?: number; preemptible?: boolean } = {}): Promise<Document> {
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
      const summary = await this.#summarize(projectId, agentId, stepId, prepared, range.messages, configSnapshot, compactionSignal, focus, authorization, idleClaimRevision)
      compactionSignal.throwIfAborted()
      this.#authorizeModel(projectId, stepId, authorization)
      const result = this.store.compactContext(projectId, agentId, summary, range.ids, prepared.sourceRevision, focus, Number(prepared.source.agent.revision))
      const selected = this.gateway.resolve(string(prepared.source.agent.model), configSnapshot.config)
      this.context.prepare(projectId, agentId, configSnapshot.config, selected.contextWindowTokens, selected.profile)
      return result
    } finally {
      this.#compactions.delete(key)
      finished.resolve(undefined)
    }
  }

  async #summarize(projectId: string, agentId: string, stepId: string | null, prepared: PreparedContext, sourceMessages: readonly ModelMessage[], configSnapshot: ConfigSnapshot, signal: AbortSignal, focus?: string, authorization?: RunAuthority, idleClaimRevision?: number): Promise<string> {
    const role = configSnapshot.config.roles.compactor
    if (role.model === null) fail('CONFIG_INVALID', 503, 'The compactor role requires a model.')
    const primary = role.model
    const candidates = idleClaimRevision === undefined ? [
      ...Array.from({ length: role.providerRouting.retryMaxAttempts }, () => primary),
      ...role.providerRouting.fallback
    ] : [primary]
    const source = JSON.stringify({ messages: sourceMessages, ...(focus === undefined ? {} : { retention_focus: focus }) })
    const previousAgent = this.store.latestModelAttempt(projectId, agentId, 'agent')
    const previousMainRequest = record(previousAgent?.request)
    const compactorTools = this.store.isSideQuestion(projectId, agentId) ? [] : this.#nativeTools(this.#modelTools(projectId, agentId, false), configSnapshot.config)
    const compaction = configSnapshot.config.compaction
    const retries = new ModelRetryBudget()
    let lastError: unknown
    for (const model of candidates) {
      if (!await retries.enter(model, signal)) continue
      signal.throwIfAborted()
      if (idleClaimRevision !== undefined) {
        if (this.config.current.config.compaction?.idle?.enabled !== true) fail('IDLE_COMPACTION_DISABLED', 409, 'Idle Compaction was disabled.')
        this.store.assertIdleCompactionClaim(projectId, agentId, idleClaimRevision, prepared.sourceRevision, Number(prepared.source.agent.revision))
      }
      const resolved = this.gateway.resolve(model, configSnapshot.config)
      const assigned = new Set(this.store.listCapabilities(projectId, agentId).map((entry) => entry.capability_id))
      if (compactorTools.some((entry) => !assigned.has(entry.id))) fail('CAPABILITY_MANIFEST_CHANGED', 409, 'A capability was revoked during Compaction.')
      const main = this.gateway.resolve(string(prepared.source.agent.model), configSnapshot.config)
      const effort = resolveReasoningEffort(configSnapshot.config, model, role.modelReasoningEffort)
      const mainEffort = previousMainRequest?.reasoningEffort ?? resolveReasoningEffort(configSnapshot.config, string(prepared.source.agent.model), string(prepared.source.agent.model_reasoning_effort))
      const previous = this.store.latestModelAttempt(projectId, agentId)
      const prefixProbe = compileModelRequest({ model, messages: sourceMessages, tools: compactorTools, reasoningEffort: effort, cacheIdentity: agentId, signal }, configSnapshot.config, previousAgent ?? undefined)
      const priorPlan = record(record(previousAgent?.preparation)?.cache_plan)
      const reusePrefix = model === (previousAgent?.model ?? prepared.source.agent.model) && effort === mainEffort && resolved.profile.digest === main.profile.digest &&
        (previousMainRequest === undefined || (previousMainRequest.routeDigest === prefixProbe.routeDigest && priorPlan?.systemDigest === prefixProbe.cachePlan.systemDigest && priorPlan.toolsDigest === prefixProbe.cachePlan.toolsDigest && priorPlan.requestOptionsDigest === prefixProbe.cachePlan.requestOptionsDigest))
      const summaryInstruction = compactionInstruction(configSnapshot.config)
      const userCompaction = configSnapshot.config.userPrompts?.compaction
      const suffix = `${summaryInstruction}\n${JSON.stringify({ ...(focus === undefined ? {} : { retention_focus: focus }) })}`
      const request = {
        cacheIdentity: agentId,
        toolChoice: 'none',
        model,
        reasoningEffort: effort,
        maxOutputTokens: compaction?.summaryMaxTokens ?? 8192,
        tools: reusePrefix ? compactorTools : [],
        signal,
        messages: reusePrefix ? [...sourceMessages, { role: 'user', content: suffix }] as readonly ModelMessage[] : [
          { role: 'system', content: resolved.profile.value.systemPrompt.content },
          ...userSystemMessages(configSnapshot.config),
          { role: 'system', content: suffix },
          { role: 'user', content: source }
        ] as readonly ModelMessage[]
      } as const
      const compiled = compileModelRequest(request, configSnapshot.config, previous ?? undefined)
      const budget = { messages: compiled.messages, tools: providerToolDefinitions(compiled.tools) }
      if (estimateRequest(budget).safe + request.maxOutputTokens + (configSnapshot.config.contextBudget?.safetyMarginTokens ?? 1024) > resolved.contextWindowTokens) {
        lastError = new Error('The complete Compaction source exceeds the Compactor context window.')
        retries.skip(model)
        continue
      }
      const attempt = this.store.createAttempt(projectId, {
        agentId,
        stepId,
        kind: 'compaction',
        model,
        profileId: resolved.profile.id,
        profileDigest: resolved.profile.digest,
        profileVersion: resolved.profile.value.version,
        configDigest: configSnapshot.digest,
        contextRevision: prepared.sourceRevision,
        request: compiledRequest(compiled),
        preparation: {
          context_digest: prepared.digest,
          token_estimate: prepared.estimate as unknown as Json,
          projection_decisions: prepared.decisions as unknown as Json,
          prompt_sources: deriveCompactionPromptSources(prepared, resolved.profile, request.messages, compiled.cachePlan.historyIds,
            compiled.messages.map(message => message.role), reusePrefix, userCompaction?.content ? userCompaction : undefined),
          cache_plan: { ...compiled.cachePlan, ...compareCachePrefix(previous?.preparation, compiled.cachePlan), compactor_prefix_reused: reusePrefix } as unknown as Json
        },
        capabilities: []
      })
      const attemptId = string(attempt.id)
      this.store.transitionAttempt(projectId, attemptId, 'PREPARED', 'RUNNING')
      let summary = ''
      let usage: Json | null = null
      let finishReason: string | undefined
      const observation = attemptObservation()
      try {
        this.#authorizeModel(projectId, stepId, authorization)
        for await (const event of this.gateway.stream({ ...request, auditContext: { projectId, taskId: string(this.store.getAgent(projectId, agentId).task_id), agentId, attemptId, purpose: 'compaction' } }, configSnapshot.config, compiled)) {
          this.#authorizeModel(projectId, stepId, authorization)
          observation.observe(event)
          if (event.type === 'tool' || event.type === 'toolStart' || event.type === 'toolResult') fail('COMPACTION_RESPONSE_INVALID', 502, 'The Compactor must not call tools.')
          if (event.type === 'text') summary += event.text
          else if (event.type === 'usage') usage = { input_tokens: event.inputTokens, output_tokens: event.outputTokens,
              ...(event.cacheReadTokens === undefined ? {} : { cache_read_tokens: event.cacheReadTokens }),
              ...(event.cacheWriteTokens === undefined ? {} : { cache_write_tokens: event.cacheWriteTokens }),
              ...(event.uncachedInputTokens === undefined ? {} : { uncached_input_tokens: event.uncachedInputTokens }) }
          else if (event.type === 'end') finishReason = event.reason
        }
        signal.throwIfAborted()
        if (finishReason !== 'stop' || estimateTokens(summary).expected > request.maxOutputTokens) fail('COMPACTION_RESPONSE_INVALID', 502, 'The Compactor did not return a complete summary within its output budget.')
        if (summary.trim().length === 0) fail('COMPACTION_EMPTY', 502, 'The Compactor returned an empty summary.')
        this.store.transitionAttempt(projectId, attemptId, 'RUNNING', 'TERMINAL', 'success', usage, null, observation.finish())
        return summary
      } catch (error) {
        lastError = error
        const current = this.store.getAttempt(projectId, attemptId)
        if (current.state === 'RUNNING') this.store.transitionAttempt(projectId, attemptId, 'RUNNING', 'TERMINAL', signal.aborted ? 'cancelled' : 'failed', usage, 'COMPACTION_FAILED', observation.finish())
        if (signal.aborted) signal.throwIfAborted()
        if (error instanceof LensError && ['AUTHORIZATION_REVOKED', 'PERMISSION_DENIED', 'AUTHORITY_REQUIRED'].includes(error.code)) throw error
        try { retries.failed(model, error) } catch { break }
      }
    }
    fail('COMPACTION_FAILED', 503, 'All Compactor routes failed.', { reason: lastError instanceof Error ? lastError.message : String(lastError) })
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
    const steps = this.store.listSteps(projectId, string(run.id), { limit: 1 }).items
    const step = steps[0]
    if (step !== undefined && step.state !== 'TERMINAL') this.store.finishStep(projectId, string(step.id), 'failed', code(error))
    else if (run.state === 'READY') this.store.rejectReadyRun(projectId, string(run.id), code(error), reason(error) ?? code(error))
  }
}

function waitForFlush(flush: Promise<void>, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  return new Promise<void>((resolve, reject) => {
    const abort = (): void => { signal.removeEventListener('abort', abort); reject(signal.reason instanceof Error ? signal.reason : new Error('Idle Compaction was cancelled.')) }
    signal.addEventListener('abort', abort, { once: true })
    void flush.then(() => { signal.removeEventListener('abort', abort); resolve() }, (error: unknown) => {
      signal.removeEventListener('abort', abort)
      reject(error instanceof Error ? error : new Error('Event Log flush failed.'))
    })
  })
}

function inputLimit(config: ConfigSnapshot, contextWindow: number): number {
  return contextWindow - (config.config.contextBudget?.outputReserveTokens ?? 4096) - (config.config.contextBudget?.safetyMarginTokens ?? 1024)
}

function compiledRequest(compiled: ReturnType<typeof compileModelRequest>): Json {
  const snapshot: Record<string, unknown> = { ...compiled }
  delete snapshot.cachePlan
  return jsonValue(snapshot)
}

function attemptObservation() {
  const start = performance.now()
  let firstOutput: number | null = null
  let firstText: number | null = null
  let cacheUsageReported = false
  const warnings: Json[] = []
  return {
    observe(event: ModelStreamEvent): void {
      if (['text', 'thinking', 'toolStart', 'tool'].includes(event.type)) firstOutput ??= Math.round(performance.now() - start)
      if (event.type === 'text') firstText ??= Math.round(performance.now() - start)
      if (event.type === 'providerWarnings') warnings.push(event.warnings)
      if (event.type === 'usage') cacheUsageReported = event.cacheReadTokens !== undefined || event.cacheWriteTokens !== undefined
    },
    finish(): Json { return { request_ms: Math.round(performance.now() - start), first_output_ms: firstOutput, first_text_ms: firstText, cache_usage_reported: cacheUsageReported, provider_warnings: warnings } }
  }
}

function policyValue(value: Json | undefined): Policy {
  if (value === 'read_only' || value === 'workspace_write' || value === 'external' || value === 'ask' || value === 'auto_approve' || value === 'full_access') return value
  fail('DATABASE_CORRUPT', 503, 'Capability policy is invalid.')
}

function string(value: Json | undefined): string {
  if (typeof value !== 'string') fail('DATABASE_CORRUPT', 503, 'A runtime field is invalid.')
  return value
}

function strings(value: Json | undefined): readonly string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) fail('DATABASE_CORRUPT', 503, 'Workspace paths are invalid.')
  return value as readonly string[]
}

/**
 * The documented error code for a failure. `RUNTIME_FAILED` is the catch-all and is not in 07's taxonomy;
 * it was answering for a missing API key, an untrusted TLS chain, the wrong auth header, an unsupported
 * reasoning effort and a Provider-rejected Tool block alike, so the one thing the reader could see said
 * nothing about any of them.
 *
 * An AI SDK error carries its kind on `name` rather than `code`, which is why it fell through to the
 * catch-all. A rejected request is `MODEL_STREAM_FAILED` (07: Provider stream failed, 502).
 */
function code(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string') return error.code
  if (isProviderError(error)) return 'MODEL_STREAM_FAILED'
  return 'RUNTIME_FAILED'
}

function isProviderError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const name = 'name' in error && typeof error.name === 'string' ? error.name : ''
  return name.startsWith('AI_')
}

/**
 * What the failure said, for `RunDetail.error.message`. The Provider's own text is the part that makes a
 * failure actionable -- "The format of the value at messages.27.content.0.toolUse.input is invalid" names
 * the fault, where `RUNTIME_FAILED` named nothing.
 *
 * Bounded, and never the whole error object: an AI SDK error can carry the entire request body, which
 * includes the Context and could include an API key from the request headers.
 */
function reason(error: unknown): string | null {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : null
  if (message === null) return null
  const trimmed = message.trim()
  return trimmed.length === 0 ? null : trimmed.slice(0, 500)
}

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value))
}

function contextLimit(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /context.{0,20}(?:length|limit|window)|too many tokens|input.{0,20}too long/i.test(message)
}

function jsonObject(value: Json | undefined): value is Readonly<Record<string, Json>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
