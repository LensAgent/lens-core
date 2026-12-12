import { performance } from 'node:perf_hooks'
import type { ConfigSnapshot } from '../config/runtime.js'
import { jsonValue } from '../core/codec.js'
import { fail, type Json, type ModelMessage, type ModelStreamEvent, type ModelTool } from '../core/domain.js'
import type { Store } from '../store/store.js'
import { compareCachePrefix } from './cache.js'
import type { PreparedContext } from './context.js'
import { deriveCompactionPromptSources, derivePreparationDiagnostics, derivePromptSources } from './diagnostics.js'
import type { compileModelRequest } from './model.js'
import type { ResolvedProfile } from './profile.js'
import type { resolveWebSearch } from './web-settings.js'

type AttemptInput = {
  readonly agentId: string
  readonly profile: ResolvedProfile
  readonly snapshot: ConfigSnapshot
  readonly context: PreparedContext
  readonly compiled: ReturnType<typeof compileModelRequest>
  readonly previousPreparation: Json | undefined
} & (
  | { kind: 'agent'; stepId: string; tools: readonly ModelTool[]; web: ReturnType<typeof resolveWebSearch> }
  | { kind: 'compaction'; stepId: string | null; messages: readonly ModelMessage[]; reusePrefix: boolean }
)

export function prepareModelAttempt(store: Store, projectId: string, input: AttemptInput) {
  const { agentId, profile, snapshot, context, compiled } = input
  const { cachePlan, ...request } = compiled
  const roles = compiled.messages.map(message => message.role)
  const instruction = snapshot.config.userPrompts?.compaction
  const promptSources = input.kind === 'agent'
    ? derivePromptSources(context, profile, cachePlan.historyIds, roles)
    : deriveCompactionPromptSources(context, profile, input.messages, cachePlan.historyIds, roles,
      input.reusePrefix, instruction?.content ? instruction : undefined)
  const { id } = store.createAttempt(projectId, {
    agentId, stepId: input.stepId, kind: input.kind, model: compiled.model,
    profileId: profile.id, profileDigest: profile.digest, profileVersion: profile.value.version,
    configDigest: snapshot.digest, contextRevision: context.sourceRevision,
    request: jsonValue(request),
    preparation: {
      context_digest: context.digest,
      ...(compiled.bodyOptions.service_tier === undefined ? {} : { requested_service_tier: compiled.bodyOptions.service_tier }),
      token_estimate: context.estimate as unknown as Json,
      projection_decisions: context.decisions as unknown as Json,
      prompt_sources: promptSources,
      cache_plan: {
        ...cachePlan, ...compareCachePrefix(input.previousPreparation, cachePlan),
        ...(input.kind === 'compaction' ? { compactor_prefix_reused: input.reusePrefix } : {})
      } as unknown as Json,
      ...(input.kind === 'agent' ? { web_search: input.web, ...derivePreparationDiagnostics(context.source, snapshot.config) } : {})
    },
    capabilities: input.kind === 'agent' ? input.tools.map(tool => ({ id: tool.id, schema: tool.inputSchema })) : []
  })
  if (typeof id !== 'string') fail('DATABASE_CORRUPT', 503, 'A runtime field is invalid.')
  if (input.kind === 'agent') {
    for (const decision of context.decisions) {
      store.appendProjectionDecision(projectId, agentId, id, decision.stage, decision.sourceTokens, decision.projectedTokens,
        { context_digest: context.digest, token_estimate_version: context.estimate.version })
    }
  }
  // Agent stream metadata must be resolved before the attempt leaves PREPARED.
  return { id, start: () => startRecording(store, projectId, id) }
}

function startRecording(store: Store, projectId: string, id: string) {
  store.transitionAttempt(projectId, id, 'PREPARED', 'RUNNING')
  const start = performance.now()
  let firstOutput: number | null = null
  let firstText: number | null = null
  let usage: Extract<ModelStreamEvent, { type: 'usage' }> | undefined
  const warnings: Json[] = []

  function finish(outcome: 'success' | 'failed' | 'cancelled', errorCode: string | null): void {
    const tokens = usage === undefined ? null : {
      input_tokens: usage.inputTokens, output_tokens: usage.outputTokens,
      ...(usage.cacheReadTokens === undefined ? {} : { cache_read_tokens: usage.cacheReadTokens }),
      ...(usage.cacheWriteTokens === undefined ? {} : { cache_write_tokens: usage.cacheWriteTokens }),
      ...(usage.uncachedInputTokens === undefined ? {} : { uncached_input_tokens: usage.uncachedInputTokens })
    }
    store.transitionAttempt(projectId, id, 'RUNNING', 'TERMINAL', outcome, tokens, errorCode, {
      request_ms: Math.round(performance.now() - start), first_output_ms: firstOutput, first_text_ms: firstText,
      cache_usage_reported: usage?.cacheReadTokens !== undefined || usage?.cacheWriteTokens !== undefined,
      ...(usage?.serviceTier === undefined ? {} : { service_tier: usage.serviceTier }),
      provider_warnings: warnings
    })
  }

  return {
    get contentStarted() { return firstOutput !== null },
    observe(event: ModelStreamEvent): void {
      if (['text', 'thinking', 'toolStart', 'tool'].includes(event.type)) firstOutput ??= Math.round(performance.now() - start)
      if (event.type === 'text') firstText ??= Math.round(performance.now() - start)
      if (event.type === 'providerWarnings') warnings.push(event.warnings)
      if (event.type === 'usage') usage = event
    },
    succeed(): void { finish('success', null) },
    fail(aborted: boolean, errorCode: string): void {
      if (store.getAttempt(projectId, id).state === 'RUNNING') finish(aborted ? 'cancelled' : 'failed', errorCode)
    }
  }
}
