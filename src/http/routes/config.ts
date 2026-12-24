import { ownEntry } from '../../config/lookup.js'
import { text } from '../../core/codec.js'
import { localPairingRequest } from '../../core/access-policy.js'
import { fail, type Json } from '../../core/domain.js'
import { authorityAllows, type RunAuthority } from '../../contracts/authorization.js'
import { effectivePromptCache, modelCredentialStatus } from '../../runtime/model.js'
import { modelReasoningEfforts, resolveProfile } from '../../runtime/profile.js'
import { compactionThreshold } from '../../runtime/compaction.js'
import { tokenEstimateVersion } from '../../runtime/tokenizer.js'
import { resolveWebSearch } from '../../runtime/web-settings.js'
import { listProviderModels } from '../../runtime/provider-catalog.js'
import { readCommunityModelCatalog } from '../../runtime/community-catalog.js'
import type { Document } from '../../store/store.js'
import { routePermissions } from '../access.js'
import {
  accessContract,
  body,
  componentSummary,
  configMeta,
  jsonObject,
  metadataRevision,
  param,
  requireLoopback,
  wholePage
} from '../helpers.js'
import { openapi } from '../schemas.js'
import type { Dependencies, RouteKit } from '../types.js'

const EFFECT_SCOPE_DESCRIPTIONS: Readonly<Record<string, string>> = {
  read_only: 'Reads Workspace state without changing it.',
  workspace_write: 'Creates or modifies files inside the Workspace.',
  external: 'Reaches a network or another external system.',
  full: "Runs an arbitrary command with the account's own permissions. Not sandboxed."
}

const POLICY_VALUE_DESCRIPTIONS: Readonly<Record<string, string>> = {
  read_only: 'Allowed when the Capability only reads.',
  workspace_write: 'Allowed to write inside the Workspace.',
  external: 'Allowed to reach external systems.',
  ask: 'Requires explicit approval for each Call.',
  auto_approve: 'Approved automatically after Policy review.',
  full_access: 'Allowed without Workspace containment.'
}

export function registerConfigRoutes(kit: RouteKit): void {
  const { dependencies, route, specs, files, context, project, requestAuthority, requestTls, replyClientSignal } = kit
  let cachedOpenApi: Json | undefined

  route('POST', '/api/v1/pair/start', (request, reply) => {
    const started = dependencies.pair.startPair(request.headers, localPairingRequest(request.socket.remoteAddress, request.headers))
    if (started.credential !== null) reply.header('Set-Cookie', dependencies.pair.cookie(started.credential, requestTls(request)))
    return { data: started.status }
  })
  route('POST', '/api/v1/pair/confirm', async request => ({ data: await dependencies.pair.confirmPair(request.headers, text(body(request).request_id, 'request_id', 128), dependencies.defaultProjectId) }))
  route('GET', '/api/v1/pair/status', (request, reply) => {
    const status = dependencies.pair.status(request.headers)
    if (status.status === 'active' && typeof request.headers.authorization === 'string') {
      reply.header('Set-Cookie', dependencies.pair.cookie(dependencies.pair.credential(request.headers), requestTls(request)))
    }
    return { data: status }
  })
  route('POST', '/api/v1/pair/logout', (request, reply) => {
    reply.header('Set-Cookie', dependencies.pair.cookie('', requestTls(request)))
    return { data: { forgotten: true } }
  })

  route('GET', '/health/live', () => ({ data: { status: 'live', instance_epoch: dependencies.events.instanceEpoch, ...componentSummary() } }))
  route('GET', '/health/ready', (_request, reply) => {
    const ready = dependencies.ready()
    if (ready.mode !== 'full') {
      return reply.status(503).send({
        error: { code: 'RUNTIME_NOT_READY', message: 'Lens Core is not ready.', retryable: true, details: { blockers: ready.blockers, ...componentSummary() } }
      })
    }
    return {
      data: {
        status: 'ready',
        ...componentSummary(),
        state_revision: String(dependencies.store.stateRevision()),
        metadata_revision: String(metadataRevision(dependencies)),
        config_digest: dependencies.config.current.digest,
        pair_digest: dependencies.pair.pairDigest,
        runtime_contract_digest: dependencies.runtime(dependencies.defaultProjectId).contractDigest(),
        pending_restart: dependencies.config.current.pendingRestart,
        access_contract: accessContract(dependencies)
      }
    }
  })
  route('POST', '/health/shutdown', (request, reply) => {
    requireLoopback(request)
    reply.raw.once('finish', () => { dependencies.requestShutdown() })
    return reply.status(202).send({ data: { status: 'stopping', ...componentSummary() } })
  })

  route('GET', '/api/v1/openapi.json', () => {
    cachedOpenApi ??= openapi(specs, dependencies.pair.cookieName)
    return cachedOpenApi
  })
  route('GET', '/api/v1/config', () => ({
    data: { ...dependencies.config.document(), ...(dependencies.mcpDiscovery === undefined ? {} : { mcp_discovery: dependencies.mcpDiscovery }) },
    meta: configMeta(dependencies)
  }))
  route('POST', '/api/v1/config/validate', (request) => {
    const source = text(body(request).content, 'content', 4 * 1024 * 1024)
    return { data: dependencies.config.validate(source) as unknown as Json }
  })
  route('PUT', '/api/v1/config', async (request) => {
    const input = body(request)
    await dependencies.config.replace(text(input.content, 'content', 4 * 1024 * 1024), text(input.expected_file_digest, 'expected_file_digest'), () => dependencies.pair.requireStrong(request.headers))
    return {
      data: { ...dependencies.config.document(), ...(dependencies.mcpDiscovery === undefined ? {} : { mcp_discovery: dependencies.mcpDiscovery }) },
      meta: configMeta(dependencies)
    }
  })
  route('POST', '/api/v1/config/mcp-servers/:server_id/refresh', async (request) => {
    await dependencies.pair.requireStrong(request.headers)
    if (dependencies.refreshMcp === undefined) fail('MCP_SERVER_UNAVAILABLE', 503, 'MCP discovery refresh is unavailable.')
    const toolCount = await dependencies.refreshMcp(param(request, 'server_id'))
    return { data: { state: 'succeeded', tool_count: toolCount } }
  })
  route('GET', '/api/v1/config/model-catalogs/:provider_id', (request) => ({ data: providerModelCatalog(dependencies, param(request, 'provider_id')) }))
  route('POST', '/api/v1/config/model-catalogs/:provider_id/refresh', async (request, reply) => {
    const providerId = param(request, 'provider_id')
    const snapshot = dependencies.config.current
    const provider = ownEntry(snapshot.config.providers, providerId)
    if (provider === undefined) fail('PROVIDER_NOT_FOUND', 404, 'The Provider is not configured.')
    const previous = dependencies.store.getProviderModelCatalog(providerId)
    const expectedRevision = previous === null ? null : Number(previous.revision)
    const modelIds = await listProviderModels(provider, replyClientSignal(request, reply))
    for (const permission of routePermissions(request.method, '/api/v1/config/model-catalogs/:provider_id/refresh')) {
      dependencies.pair.validateAuthority(requestAuthority(request), permission)
    }
    if (dependencies.config.current.digest !== snapshot.digest) fail('CONFIG_CONFLICT', 409, 'The configuration changed during Provider discovery.')
    dependencies.store.saveProviderModelCatalog(dependencies.defaultProjectId, providerId, provider.adapter, snapshot.digest, modelIds, expectedRevision)
    return { data: providerModelCatalog(dependencies, providerId) }
  })
  route('GET', '/api/v1/config/model-catalogs/:provider_id/community', (request) => ({ data: communityModelCatalog(dependencies, param(request, 'provider_id')) }))
  route('POST', '/api/v1/config/model-catalogs/:provider_id/community/refresh', async (request, reply) => {
    const providerId = param(request, 'provider_id')
    const sourceProviderId = text(body(request).source_provider_id, 'source_provider_id', 128)
    const snapshot = dependencies.config.current
    if (ownEntry(snapshot.config.providers, providerId) === undefined) fail('PROVIDER_NOT_FOUND', 404, 'The Provider is not configured.')
    const previous = dependencies.store.getCommunityModelCatalog(providerId)
    const expectedRevision = previous === null ? null : Number(previous.revision)
    const models = await readCommunityModelCatalog(sourceProviderId, replyClientSignal(request, reply))
    for (const permission of routePermissions(request.method, '/api/v1/config/model-catalogs/:provider_id/community/refresh')) {
      dependencies.pair.validateAuthority(requestAuthority(request), permission)
    }
    if (dependencies.config.current.digest !== snapshot.digest) fail('CONFIG_CONFLICT', 409, 'The configuration changed during catalog discovery.')
    dependencies.store.saveCommunityModelCatalog(dependencies.defaultProjectId, providerId, sourceProviderId, snapshot.digest, models, expectedRevision)
    return { data: communityModelCatalog(dependencies, providerId) }
  })
  route('GET', '/api/v1/access', (request) => {
    const authority = requestAuthority(request)
    return {
      data: {
        client_id: authority.clientId,
        strong_trust: context(request)?.ingress.strongTrust === true,
        permissions: authority.permissions,
        project_ids: authority.projectIds,
        auth_epoch: authority.authEpoch,
        policy_revision: authority.policyRevision
      }
    }
  })
  route('GET', '/api/v1/config/files', async () => ({
    data: [{ id: 'lens', format: 'jsonc' }, { id: 'pair', format: 'json' }, ...(await files().list()).map(id => ({ id, format: id.endsWith('jsonc') ? 'jsonc' : 'json' }))]
  }))
  route('GET', '/api/v1/config/files/:file_id', async (request) => {
    const fileId = param(request, 'file_id')
    if (fileId === 'lens') return { data: dependencies.config.document() }
    if (fileId === 'pair') return { data: await dependencies.pair.document() }
    return { data: await files().document(fileId) }
  })
  route('PUT', '/api/v1/config/files/:file_id', async (request) => {
    const input = body(request)
    const source = text(input.content, 'content', 4 * 1024 * 1024)
    const expected = text(input.expected_file_digest, 'expected_file_digest')
    const fileId = param(request, 'file_id')
    if (fileId === 'lens') {
      await dependencies.config.replace(source, expected, () => dependencies.pair.requireStrong(request.headers))
      return { data: dependencies.config.document() }
    }
    if (fileId === 'pair') {
      await dependencies.pair.replace(source, expected, request.headers)
      return { data: { saved: true } }
    }
    await files().replace(fileId, source, expected, () => dependencies.pair.requireStrong(request.headers, ['config.write', 'pair.manage']))
    return { data: await files().document(fileId) }
  })
  route('GET', '/api/v1/config/options', (request) => ({ data: configOptions(dependencies, project(request), requestAuthority(request)) }))
  route('GET', '/api/v1/capabilities', (request) => ({ data: wholePage(dependencies.runtime(project(request)).registry.catalog(), dependencies) }))
  route('GET', '/api/v1/capabilities/:capability_id', (request) => ({ data: dependencies.runtime(project(request)).registry.get(param(request, 'capability_id')) }))
}

function providerModelCatalog(dependencies: Dependencies, providerId: string): Document {
  const snapshot = dependencies.config.current
  const provider = ownEntry(snapshot.config.providers, providerId)
  if (provider === undefined) fail('PROVIDER_NOT_FOUND', 404, 'The Provider is not configured.')
  const catalog = dependencies.store.getProviderModelCatalog(providerId)
  if (catalog !== null && (!Array.isArray(catalog.model_ids) || catalog.model_ids.some(id => typeof id !== 'string'))) {
    fail('DATABASE_CORRUPT', 503, 'The stored Provider model catalog is invalid.')
  }
  return {
    provider_id: providerId, configured_adapter: provider.adapter, source: 'provider_api',
    model_ids: catalog?.model_ids ?? [], fetched_at: catalog?.fetched_at ?? null, content_digest: catalog?.content_digest ?? null,
    revision: catalog?.revision ?? null, configuration_changed: catalog !== null && catalog.config_digest !== snapshot.digest
  }
}

function communityModelCatalog(dependencies: Dependencies, providerId: string): Document {
  const snapshot = dependencies.config.current
  if (ownEntry(snapshot.config.providers, providerId) === undefined) fail('PROVIDER_NOT_FOUND', 404, 'The Provider is not configured.')
  const catalog = dependencies.store.getCommunityModelCatalog(providerId)
  if (catalog !== null && (!Array.isArray(catalog.models) || (catalog.models as readonly Json[]).some(model => {
    if (!jsonObject(model)) return true
    return typeof model.model_id !== 'string' || typeof model.context_window_tokens !== 'number'
      || !Number.isSafeInteger(model.context_window_tokens) || model.context_window_tokens < 1
      || (model.source_updated_at !== null && typeof model.source_updated_at !== 'string')
  }))) fail('DATABASE_CORRUPT', 503, 'The stored community model catalog is invalid.')
  return {
    provider_id: providerId, source: 'models.dev', source_provider_id: catalog?.source_provider_id ?? null,
    models: catalog?.models ?? [], fetched_at: catalog?.fetched_at ?? null, content_digest: catalog?.content_digest ?? null,
    revision: catalog?.revision ?? null, configuration_changed: catalog !== null && catalog.config_digest !== snapshot.digest
  }
}

function configOptions(dependencies: Dependencies, projectId: string, authority: RunAuthority): Readonly<Record<string, Json>> {
  const config = dependencies.config.current.config
  const terminalAccess = (policy = 'ask') => {
    if (!config.roles.agent.capabilities.includes('terminal_command_run')) return 'unassigned'
    if (!['ask', 'auto_approve', 'full_access'].includes(policy)) return 'policy_denied'
    if (!authorityAllows(authority, 'process.execute', projectId)
      || (policy === 'full_access' && !authorityAllows(authority, 'host.full_access', projectId))) return 'permission_denied'
    return policy
  }
  const profiles = config.modelHarnessProfiles ?? {}
  const models = Object.entries(config.providers).flatMap(([providerId, provider]) =>
    Object.entries(provider.models).map(([modelId, model]) => {
      const allowed = modelReasoningEfforts(config, `${providerId}/${modelId}`)
      const cache = effectivePromptCache(config, provider, model, resolveProfile(config, model.harnessProfile))
      return {
        model_reference: `${providerId}/${modelId}`,
        credential_status: modelCredentialStatus(provider),
        web_search: resolveWebSearch(config, `${providerId}/${modelId}`),
        allowed_reasoning_efforts: allowed,
        default_reasoning_effort: allowed[0] ?? '',
        harness_profile_id: model.harnessProfile ?? '',
        harness_profile_version: model.harnessProfile === undefined ? 0 : ownEntry(profiles, model.harnessProfile)?.version ?? 0,
        context_window_tokens: model.contextWindowTokens,
        automatic_compaction_threshold_tokens: compactionThreshold(config, `${providerId}/${modelId}`, model.contextWindowTokens),
        max_output_tokens: model.maxOutputTokens,
        compaction_threshold_source: model.compactionThresholdTokens !== undefined ? 'model' : provider.compactionThresholdTokens !== undefined ? 'provider' : 'default',
        token_estimate_version: tokenEstimateVersion,
        input_limit_estimate: 'safe',
        effective_cache_mode: cache.mode,
        cache_disabled_reason: cache.disabledReason,
        usage_reliable: model.usageReliable ?? null,
        cache_supported: (model.promptCache ?? provider.promptCache)?.mode !== undefined ? (model.promptCache ?? provider.promptCache)?.mode !== 'off' : model.cacheSupported ?? null,
        prompt_cache: model.promptCache ?? provider.promptCache ?? null
      }
    }))
  return {
    config_digest: dependencies.config.current.digest,
    catalog_revision: String(metadataRevision(dependencies)),
    user_prompts_supported: true,
    provider_model_catalog_supported: true,
    community_model_catalog_supported: true,
    google_model_adapter_supported: true,
    openai_service_tier_supported: true,
    turn_effects_supported: true,
    directory_snapshot_paging_supported: true,
    context_override_cas_supported: true,
    initial_prompt_defaults_supported: true,
    initial_prompt_default_version: dependencies.config.current.config.userPrompts?.initial?.content
      ? dependencies.config.current.config.userPrompts.initial.version : null,
    idle_compaction_supported: true,
    shell_discovery_supported: true,
    side_questions_supported: true,
    models,
    model_profiles: Object.entries(profiles).map(([id, profile]) => ({
      id,
      version: profile.version,
      reasoning_state_round_trip: profile.semantics.reasoningStateRoundTrip,
      thinking_continuation: profile.semantics.thinkingContinuation,
      cache_enabled_by_default: profile.cache.enabledByDefault
    })),
    roles: Object.entries(config.roles).map(([role, value]) => ({
      role,
      default_model_reference: value.model ?? '',
      default_reasoning_effort: value.modelReasoningEffort ?? '',
      fallback_model_references: value.providerRouting.fallback,
      policy_preset: value.policyPreset
    })),
    policy_presets: Object.entries(config.policyPresets).map(([name, preset]) => ({
      name,
      terminal_access: terminalAccess(ownEntry(preset.capabilities, 'terminal_command_run')),
      values: preset.capabilities,
      value_descriptions: POLICY_VALUE_DESCRIPTIONS
    })),
    effect_scope_descriptions: EFFECT_SCOPE_DESCRIPTIONS,
    providers: Object.keys(config.providers),
    capabilities: dependencies.runtime(projectId).registry.list().map((entry) => entry.id)
  } as Readonly<Record<string, Json>>
}
