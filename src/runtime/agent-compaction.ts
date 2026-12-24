import { fail, LensError, type ModelMessage } from '../core/domain.js'
import type { ConfigRuntime, ConfigSnapshot } from '../config/runtime.js'
import type { Store } from '../store/store.js'
import type { CapabilityRegistry } from './capabilities.js'
import type { PreparedContext } from './context.js'
import { compileModelRequest, type AiModelGateway } from './model.js'
import { record } from './cache.js'
import { resolveReasoningEffort } from './profile.js'
import { prepareModelAttempt } from './model-attempt.js'
import { ModelRetryBudget } from './model-retry.js'
import { compactionInstruction, userSystemMessages } from './prompt-settings.js'
import type { RunAuthority } from '../contracts/authorization.js'
import { buildModelTools, modelCandidates, requireString, selectNativeTools, type AuthorizeModel } from './agent-helpers.js'

const MAX_COMPACTION_SUMMARY_CHARS = 512 * 1024

export interface CompactionHost {
  readonly store: Store
  readonly config: ConfigRuntime
  readonly gateway: AiModelGateway
  readonly registry: CapabilityRegistry
  readonly authorizeModel: AuthorizeModel
}

export async function summarizeForCompaction(
  host: CompactionHost,
  projectId: string,
  agentId: string,
  stepId: string | null,
  prepared: PreparedContext,
  sourceMessages: readonly ModelMessage[],
  configSnapshot: ConfigSnapshot,
  signal: AbortSignal,
  focus?: string,
  authorization?: RunAuthority,
  idleClaimRevision?: number
): Promise<string> {
  const role = configSnapshot.config.roles.compactor
  if (role.model === null) fail('CONFIG_INVALID', 503, 'The compactor role requires a model.')
  const candidates = idleClaimRevision === undefined ? modelCandidates(role.model, role.providerRouting) : [role.model]
  const source = JSON.stringify({ messages: sourceMessages, ...(focus === undefined ? {} : { retention_focus: focus }) })
  const previousAgent = host.store.latestModelAttempt(projectId, agentId, 'agent')
  const previousMainRequest = record(previousAgent?.request)
  const compactorTools = host.store.isSideQuestion(projectId, agentId)
    ? []
    : selectNativeTools(buildModelTools(host.store.listCapabilities(projectId, agentId), host.registry, false), host.registry, configSnapshot.config, host.authorizeModel(projectId, stepId, authorization))
  const retries = new ModelRetryBudget()
  let lastError: unknown
  for (const model of candidates) {
    if (!await retries.enter(model, signal)) continue
    signal.throwIfAborted()
    if (idleClaimRevision !== undefined) {
      if (host.config.current.config.compaction?.idle?.enabled !== true) fail('IDLE_COMPACTION_DISABLED', 409, 'Idle Compaction was disabled.')
      host.store.assertIdleCompactionClaim(projectId, agentId, idleClaimRevision, prepared.sourceRevision, Number(prepared.source.agent.revision))
    }
    const resolved = host.gateway.resolve(model, configSnapshot.config)
    const assigned = new Set(host.store.listCapabilities(projectId, agentId).map((entry) => entry.capability_id))
    if (compactorTools.some((entry) => !assigned.has(entry.id))) fail('CAPABILITY_MANIFEST_CHANGED', 409, 'A capability was revoked during Compaction.')
    const main = host.gateway.resolve(requireString(prepared.source.agent.model), configSnapshot.config)
    const effort = resolveReasoningEffort(configSnapshot.config, model, role.modelReasoningEffort)
    const mainEffort = previousMainRequest?.reasoningEffort ?? resolveReasoningEffort(configSnapshot.config, requireString(prepared.source.agent.model), requireString(prepared.source.agent.model_reasoning_effort))
    const previous = host.store.latestModelAttempt(projectId, agentId)
    const prefixProbe = compileModelRequest({ model, messages: sourceMessages, tools: compactorTools, reasoningEffort: effort, cacheIdentity: agentId, signal }, configSnapshot.config, previousAgent ?? undefined)
    const priorPlan = record(record(previousAgent?.preparation)?.cache_plan)
    const reusePrefix = model === (previousAgent?.model ?? prepared.source.agent.model) && effort === mainEffort && resolved.profile.digest === main.profile.digest &&
      (previousMainRequest === undefined || (previousMainRequest.routeDigest === prefixProbe.routeDigest && priorPlan?.systemDigest === prefixProbe.cachePlan.systemDigest && priorPlan.toolsDigest === prefixProbe.cachePlan.toolsDigest && priorPlan.requestOptionsDigest === prefixProbe.cachePlan.requestOptionsDigest))
    const summaryInstruction = compactionInstruction(configSnapshot.config)
    const suffix = `${summaryInstruction}\n${JSON.stringify({ ...(focus === undefined ? {} : { retention_focus: focus }) })}`
    const request = {
      cacheIdentity: agentId,
      toolChoice: 'none',
      model,
      reasoningEffort: effort,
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
    const attempt = prepareModelAttempt(host.store, projectId, {
      kind: 'compaction', agentId, stepId, context: prepared, compiled,
      snapshot: configSnapshot, profile: resolved.profile, previousPreparation: previous?.preparation,
      messages: request.messages, reusePrefix
    })
    const recording = attempt.start()
    let summary = ''
    let finishReason: string | undefined
    try {
      host.authorizeModel(projectId, stepId, authorization)
      for await (const event of host.gateway.stream({ ...request, purpose: 'compaction' }, configSnapshot.config, compiled)) {
        host.authorizeModel(projectId, stepId, authorization)
        recording.observe(event)
        if (event.type === 'tool' || event.type === 'toolStart' || event.type === 'toolResult') fail('COMPACTION_RESPONSE_INVALID', 502, 'The Compactor must not call tools.')
        if (event.type === 'text') {
          if (summary.length + event.text.length > MAX_COMPACTION_SUMMARY_CHARS) {
            fail('COMPACTION_RESPONSE_INVALID', 502, 'The Compactor summary exceeded the maximum allowed length.')
          }
          summary += event.text
        } else if (event.type === 'end') finishReason = event.reason
      }
      signal.throwIfAborted()
      if (finishReason !== 'stop') fail('COMPACTION_RESPONSE_INVALID', 502, 'The Compactor did not return a complete summary.')
      if (summary.trim().length === 0) fail('COMPACTION_EMPTY', 502, 'The Compactor returned an empty summary.')
      recording.succeed()
      return summary
    } catch (error) {
      lastError = error
      recording.fail(signal.aborted, 'COMPACTION_FAILED')
      if (signal.aborted) signal.throwIfAborted()
      if (error instanceof LensError && ['AUTHORIZATION_REVOKED', 'PERMISSION_DENIED', 'AUTHORITY_REQUIRED'].includes(error.code)) throw error
      try { retries.failed(model, error) } catch { break }
    }
  }
  fail('COMPACTION_FAILED', 503, 'All Compactor routes failed.', { reason: lastError instanceof Error ? lastError.message : String(lastError) })
}
