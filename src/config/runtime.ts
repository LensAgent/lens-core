import { createHash } from 'node:crypto'
import { watch, type FSWatcher } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, normalize, resolve, win32 } from 'node:path'
import { writePairFile as writeManagedFile } from '../core/pair-file.js'
import { Ajv, type ErrorObject, type ValidateFunction } from 'ajv'
import { canonicalize } from 'json-canonicalize'
import { parse, type ParseError } from 'jsonc-parser'
import { fail, type Json } from '../core/domain.js'
import { ownEntry } from './lookup.js'
import { ConfigSchema, type HarnessConfig } from './schema.js'
import { googleReasoningLevels, isGoogleReasoningLevel, modelReasoningEfforts } from '../runtime/profile.js'
import { resolveWebSearch } from '../runtime/web-settings.js'

export interface ConfigSnapshot {
  readonly config: HarnessConfig
  /**
   * The file's own parse, before restart-only settings are held back.
   *
   * `config` is the effective config, which keeps the previous value for anything that needs a
   * restart. Rendering the document from that made a written-but-pending change invisible: a client
   * could not see the setting it had just saved, and -- worse -- read/modify/write through the
   * document would have written the file back without it.
   */
  readonly fileConfig: HarnessConfig
  readonly digest: string
  readonly fileDigest: string
  readonly metadataRevision: number
  readonly pendingRestart: readonly string[]
  readonly appliedHot: readonly string[]
  readonly error: string | null
}

export interface ConfigDocument {
  readonly content: string | null
  readonly content_omitted: boolean
  readonly file_size_bytes: string
  readonly file_digest: string
  readonly active_config_digest: string
  readonly file_valid: boolean
  readonly validation_errors: readonly Json[]
  readonly validation_warnings: readonly Json[]
  readonly applied_hot: readonly string[]
  readonly pending_restart: readonly string[]
}

export class ConfigRuntime {
  readonly path: string
  readonly #validate: ValidateFunction<HarnessConfig>
  #snapshot: ConfigSnapshot | undefined
  #watcher: FSWatcher | undefined
  #reloadTail: Promise<void> = Promise.resolve()
  #source: string | null = null
  #onChange: ((snapshot: ConfigSnapshot) => void) | undefined

  constructor(readonly root: string, path = 'config/lens.jsonc') {
    this.path = resolve(root, path)
    this.#validate = new Ajv({ allErrors: true, strict: false }).compile<HarnessConfig>(ConfigSchema)
  }

  get current(): ConfigSnapshot {
    if (this.#snapshot === undefined) fail('CONFIG_UNAVAILABLE', 503, 'Configuration has not been loaded.')
    return this.#snapshot
  }

  async load(): Promise<ConfigSnapshot> {
    let source: string
    try {
      source = await readFile(this.path, 'utf8')
    } catch (error) {
      this.#source = null
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
        fail('CONFIG_INVALID', 503, 'The configuration file was not found. Run "lens-core init" from the installation directory, or "lens-core init --config <file>" for a custom path.', { reason: message(error) })
      }
      fail('CONFIG_INVALID', 503, 'The configuration file could not be read.', { reason: message(error) })
    }
    this.#source = source
    const previous = this.#snapshot
    const fileDigest = hash(source)
    if (previous?.fileDigest === fileDigest && previous.error === null) return previous
    const candidate = this.#parse(source, true)
    const config = previous === undefined ? candidate : effective(previous.config, candidate)
    const next: ConfigSnapshot = {
      config,
      fileConfig: candidate,
      digest: hash(canonicalize(config)),
      fileDigest,
      metadataRevision: (previous?.metadataRevision ?? 0) + 1,
      pendingRestart: previous === undefined ? [] : restartPending(previous.config, candidate),
      appliedHot: previous === undefined ? [] : appliedHot(previous.config, candidate),
      error: null
    }
    this.#snapshot = next
    if (previous !== undefined) {
      try { this.#onChange?.(next) } catch {
        this.#snapshot = { ...next, error: 'CONFIG_APPLY_FAILED', appliedHot: [] }
        fail('CONFIG_APPLY_FAILED', 503, 'Configuration was saved but could not be applied.')
      }
    }
    return next
  }

  parse(source: string): HarnessConfig {
    return this.#parse(source, false)
  }

  #parse(source: string, fromDisk: boolean): HarnessConfig {
    const errors: ParseError[] = []
    const document = parse(source, errors, { allowTrailingComma: true }) as unknown
    // Older installation templates included this section even with no servers configured.
    if (fromDisk && typeof document === 'object' && document !== null && 'lspServers' in document) {
      delete document.lspServers
    }
    if (errors.length > 0 || !this.#validate(document)) {
      fail('CONFIG_INVALID', 400, 'The configuration is invalid.', { issues: issues(errors, this.#validate.errors) })
    }
    const semantic = semanticIssues(document)
    if (semantic.length > 0) fail('CONFIG_INVALID', 400, 'The configuration is invalid.', { issues: semantic })
    // Normalize existing installations without exposing aliases for retired capabilities.
    const retired = new Set(['compact', 'lsp_request', 'subagent_broadcast', 'read_pdf', 'git_worktree_create', 'revert_call'])
    const rename = (id: string): string => id === 'subagent_wait' || id === 'wait_agent' ? 'wait_agents'
      : id === 'wait_tool' ? 'wait_tools' : id === 'subagent_message' ? 'agents_send_messages'
      : id === 'slash_command_list' || id === 'slash_command_run' ? 'slash_command' : id === 'update_plan' || id === 'update_todo' ? 'todo' : id
    const normalize = (ids: string[]): string[] => [...new Set(ids.filter(id => !retired.has(id)).map(rename))]
    if (document.localPtc?.nativeCapabilities) document.localPtc.nativeCapabilities = normalize(document.localPtc.nativeCapabilities)
    for (const role of Object.values(document.roles)) {
      role.capabilities = normalize(role.capabilities)
      if (role.capabilities.includes('terminal_command_run') && !role.capabilities.includes('list_terminal_sessions')) {
        role.capabilities.push('list_terminal_sessions')
      }
    }
    for (const preset of Object.values(document.policyPresets)) {
      const policies = preset.capabilities
      const previous = policies.update_todo ?? policies.update_plan
      if (policies.todo === undefined && previous !== undefined) policies.todo = previous
      const slashPolicy = policies.slash_command_run ?? policies.slash_command_list
      if (policies.slash_command === undefined && slashPolicy !== undefined) policies.slash_command = slashPolicy
      if (policies.agents_send_messages === undefined && policies.subagent_message !== undefined) policies.agents_send_messages = policies.subagent_message
      delete policies.subagent_message
      for (const legacy of ['wait_agent', 'subagent_wait', 'wait_tool']) {
        const policy = policies[legacy]
        if (policy !== undefined) policies[rename(legacy)] ??= policy
        Reflect.deleteProperty(policies, legacy)
      }
      for (const id of retired) Reflect.deleteProperty(policies, id)
      delete policies.slash_command_list
      delete policies.slash_command_run
      delete policies.update_plan
      delete policies.update_todo
    }
    return document
  }

  validate(source: string): { readonly valid: boolean; readonly normalized_digest: string | null; readonly errors: readonly Json[]; readonly warnings: readonly Json[] } {
    try {
      const config = this.parse(source)
      return { valid: true, normalized_digest: hash(canonicalize(config)), errors: [], warnings: unsupportedSettings(config) }
    } catch (error) {
      return { valid: false, normalized_digest: null, errors: validationDetails(error), warnings: [] }
    }
  }

  replace(source: string, expectedFileDigest: string, authorize: () => void | Promise<void> = () => {}): Promise<ConfigSnapshot> {
    const operation = this.#reloadTail.then(async () => {
      await authorize()
      const currentSource = await readFile(this.path, 'utf8')
      if (expectedFileDigest !== hash(currentSource)) fail('CONFIG_CONFLICT', 409, 'The configuration file changed.')
      this.parse(source)
      await writeManagedFile(this.path, source, async () => {
        await authorize()
        if (expectedFileDigest !== hash(await readFile(this.path, 'utf8'))) fail('CONFIG_CONFLICT', 409, 'The configuration file changed.')
      })
      return await this.load()
    })
    this.#reloadTail = operation.then(() => undefined, () => undefined)
    return operation
  }

  start(onChange: (snapshot: ConfigSnapshot) => void): void {
    this.#onChange = onChange
    this.#watcher = watch(dirname(this.path), (_event, filename) => {
      if (filename !== null && filename !== basename(this.path)) return
      this.#reloadTail = this.#reloadTail.then(async () => {
        try {
          await this.load()
        } catch (error) {
          const current = this.current
          const source = await readFile(this.path, 'utf8').catch(() => null)
          this.#source = source
          const next: ConfigSnapshot = {
            ...current,
            fileDigest: hash(source ?? ''),
            metadataRevision: current.metadataRevision + 1,
            error: message(error)
          }
          this.#snapshot = next
          try { onChange(next) } catch { /* Snapshot retains the visible application error. */ }
        }
      }).catch(() => undefined)
    })
  }

  close(): void {
    this.#watcher?.close()
    this.#watcher = undefined
  }

  document(): ConfigDocument {
    const snapshot = this.current
    const content = this.#source
    return {
      content,
      content_omitted: content === null,
      // Documented as a decimal string, like the revisions, so a client never has to guess
      // whether a large size arrived as a number.
      file_size_bytes: String(Buffer.byteLength(content ?? '')),
      file_digest: snapshot.fileDigest,
      active_config_digest: snapshot.digest,
      file_valid: snapshot.error === null && content !== null,
      // `SchemaIssue` carries a path and a stable code beside the message.
      validation_errors: snapshot.error === null && content !== null
        ? []
        : [{ path: '/', code: 'CONFIG_INVALID', message: snapshot.error ?? 'The configuration file could not be read.' }],
      validation_warnings: unsupportedSettings(snapshot.fileConfig),
      applied_hot: snapshot.appliedHot,
      pending_restart: snapshot.pendingRestart
    }
  }
}

export function resolveSecret(value: string | { readonly env: string; readonly optional?: boolean } | undefined): string | undefined {
  if (typeof value === 'string') return value
  if (value === undefined) return undefined
  const secret = process.env[value.env]
  if ((secret === undefined || secret.length === 0) && value.optional !== true) {
    fail('MODEL_CREDENTIAL_MISSING', 503, `Environment variable ${value.env} is required.`)
  }
  return secret
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function issues(parseErrors: readonly ParseError[], validationErrors: readonly ErrorObject[] | null | undefined): Json {
  return [
    ...parseErrors.map((error) => ({ kind: 'parse', offset: error.offset, length: error.length })),
    ...(validationErrors ?? []).map((error) => ({ kind: 'schema', path: error.instancePath, message: error.message ?? 'invalid' }))
  ]
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function validationDetails(error: unknown): readonly Json[] {
  if (typeof error === 'object' && error !== null && 'details' in error) {
    const details = error.details
    if (typeof details === 'object' && details !== null && !Array.isArray(details) && 'issues' in details && Array.isArray(details.issues)) return details.issues as readonly Json[]
  }
  return [{ message: message(error) }]
}

function semanticIssues(config: HarnessConfig): Json[] {
  const result: Json[] = []
  const issue = (path: string, messageValue: string): void => { result.push({ kind: 'semantic', path, message: messageValue }) }
  const profiles = new Set(Object.keys(config.modelHarnessProfiles ?? {}))
  for (const [providerId, provider] of Object.entries(config.providers)) {
    if (!/^[a-z0-9][a-z0-9._-]{0,127}$/u.test(providerId)) issue(`/providers/${providerId}`, 'Provider ID is invalid.')
    for (const [name, value] of Object.entries(provider.options.headers ?? {})) {
      if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u.test(name) || hasControl(value)) issue(`/providers/${providerId}/options/headers`, 'Provider header name or value is invalid.')
    }
    if (provider.adapter === '@ai-sdk/openai-compatible' && provider.options.baseURL === undefined) issue(`/providers/${providerId}/options/baseURL`, 'OpenAI-compatible providers require baseURL.')
    if (provider.adapter === '@ai-sdk/google' && provider.reasoningEfforts?.some(value => !isGoogleReasoningLevel(value))) {
      issue(`/providers/${providerId}/reasoningEfforts`, `Google reasoning levels must be one of: ${googleReasoningLevels.join(', ')}.`)
    }
    for (const [modelId, model] of Object.entries(provider.models)) {
      if (model.nativeWebSearch === true && provider.adapter !== '@ai-sdk/openai' && provider.adapter !== '@ai-sdk/anthropic') issue(`/providers/${providerId}/models/${modelId}/nativeWebSearch`, 'This adapter does not implement provider-native search.')
      if (model.serviceTier !== undefined && provider.adapter !== '@ai-sdk/openai') {
        issue(`/providers/${providerId}/models/${modelId}/serviceTier`, 'Service tiers require the OpenAI Responses adapter.')
      }
      if (provider.adapter === '@ai-sdk/google' && model.reasoningEfforts?.some(value => !isGoogleReasoningLevel(value))) {
        issue(`/providers/${providerId}/models/${modelId}/reasoningEfforts`, `Google reasoning levels must be one of: ${googleReasoningLevels.join(', ')}.`)
      }
      if (modelReasoningEfforts(config, `${providerId}/${modelId}`).length === 0) issue(`/providers/${providerId}/models/${modelId}/reasoningEfforts`, 'Declare reasoningEfforts on the Model or its Provider.')
      if (modelId.length === 0 || modelId.includes('\n')) issue(`/providers/${providerId}/models/${modelId}`, 'Model ID is invalid.')
      if (model.catalogMetadata !== undefined && model.catalogMetadata.modelId !== modelId) issue(`/providers/${providerId}/models/${modelId}/catalogMetadata/modelId`, 'Catalog metadata must use the exact Model ID.')
      if (model.harnessProfile !== undefined && !profiles.has(model.harnessProfile)) issue(`/providers/${providerId}/models/${modelId}/harnessProfile`, 'Model Harness Profile does not exist.')
      if (provider.adapter === '@ai-sdk/openai-compatible' && model.harnessProfile !== undefined && config.modelHarnessProfiles?.[model.harnessProfile]?.semantics.reasoningStateRoundTrip === 'required') {
        issue(`/providers/${providerId}/models/${modelId}/harnessProfile`, 'This adapter cannot guarantee required reasoning state round trips.')
      }
      const cache = model.promptCache ?? provider.promptCache
      if (cache !== undefined) {
        const path = `/providers/${providerId}/models/${modelId}/promptCache`
        if ((cache.mode === 'anthropic' && provider.adapter !== '@ai-sdk/anthropic') || (cache.mode === 'openai-explicit' && provider.adapter !== '@ai-sdk/openai')) issue(path, 'Cache mode must match the Provider adapter.')
        if (cache.ttl !== undefined && !((cache.mode === 'anthropic' && (cache.ttl === '5m' || cache.ttl === '1h')) ||
          (cache.mode === 'openai-explicit' && (cache.ttl === '30m' || cache.ttl === '12h')))) issue(path, 'Cache TTL must match an explicit cache mode.')
        if (cache.retention !== undefined && (provider.adapter !== '@ai-sdk/openai' || cache.mode !== 'implicit')) issue(path, 'Cache retention applies only to OpenAI implicit caching.')
      }
      const threshold = model.compactionThresholdTokens ?? provider.compactionThresholdTokens
      if (threshold !== undefined && threshold > model.contextWindowTokens) issue(`/providers/${providerId}/models/${modelId}/compactionThresholdTokens`, 'The effective Compaction threshold cannot exceed the model context window.')
    }
  }
  for (const [roleName, role] of Object.entries(config.roles)) {
    const agentRole = roleName === 'agent' || roleName === 'subagent'
    const model = role.model === null ? undefined : configuredModel(config, role.model)
    if (model === undefined) issue(`/roles/${roleName}/model`, 'Role model is not configured.')
    if (agentRole) {
      for (const reference of [...(role.model === null ? [] : [role.model]), ...role.providerRouting.fallback]) {
        const candidate = configuredModel(config, reference)
        if (candidate !== undefined && (config.contextBudget?.outputReserveTokens ?? 4096) + (config.contextBudget?.safetyMarginTokens ?? 1024) >= candidate.contextWindowTokens) {
          issue(`/roles/${roleName}/model`, `Model ${reference} must leave input space after the output reserve and safety margin.`)
        }
      }
    }
    if (role.modelReasoningEffort === null) issue(`/roles/${roleName}/modelReasoningEffort`, 'Role reasoning effort is required.')
    else if (model !== undefined && role.model !== null) {
      if (!modelReasoningEfforts(config, role.model).includes(role.modelReasoningEffort)) issue(`/roles/${roleName}/modelReasoningEffort`, 'Select an effort from the Model or Provider reasoningEfforts.')
    }
    if (agentRole && (role.policyPreset === null || !Object.hasOwn(config.policyPresets, role.policyPreset))) issue(`/roles/${roleName}/policyPreset`, 'Agent roles require an existing Policy preset.')
    if ((agentRole || roleName === 'compactor') && role.contextStrategy !== 'default') issue(`/roles/${roleName}/contextStrategy`, 'The v1 Context Strategy is default.')
    if (roleName === 'compactor' && (role.policyPreset !== null || role.capabilities.length > 0)) issue(`/roles/${roleName}`, 'Compactor has no Policy or Capabilities.')
    if (roleName === 'auto-review' && (role.policyPreset !== null || role.capabilities.length > 0 || role.contextStrategy !== null)) issue(`/roles/${roleName}`, 'Auto Review has no Policy, Capabilities or Context Strategy.')
    if (new Set(role.providerRouting.fallback).size !== role.providerRouting.fallback.length) issue(`/roles/${roleName}/providerRouting/fallback`, 'Fallback models must be unique.')
    for (const reference of role.providerRouting.fallback) {
      if (configuredModel(config, reference) === undefined) issue(`/roles/${roleName}/providerRouting/fallback`, `Fallback model ${reference} is not configured.`)
      else if (role.modelReasoningEffort !== null && !modelReasoningEfforts(config, reference).includes(role.modelReasoningEffort)) issue(`/roles/${roleName}/providerRouting/fallback`, `Fallback model ${reference} does not list the selected effort ${role.modelReasoningEffort}.`)
    }
  }
  for (const [serverId, server] of Object.entries(config.mcpServers ?? {})) {
    if (server.transport === 'stdio') {
      if (hasControl(server.command) || server.args?.some(hasControl) === true) issue(`/mcpServers/${serverId}`, 'MCP command and arguments must not contain control characters.')
      for (const [name, value] of Object.entries(server.env ?? {})) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name)) issue(`/mcpServers/${serverId}/env`, 'MCP environment variable name is invalid.')
        if (typeof value === 'string' && value.includes('\0')) issue(`/mcpServers/${serverId}/env/${name}`, 'MCP environment value must not contain NUL.')
      }
      continue
    }
    let endpoint: URL | null = null
    try { endpoint = new URL(server.endpoint) } catch { issue(`/mcpServers/${serverId}/endpoint`, 'MCP endpoint must be an absolute URL.') }
    if (endpoint !== null && (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username.length > 0 || endpoint.password.length > 0)) issue(`/mcpServers/${serverId}/endpoint`, 'MCP endpoint must be HTTP(S) without URL credentials.')
    for (const [name, value] of Object.entries(server.headers ?? {})) {
      const lower = name.toLowerCase()
      if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u.test(name) || ['content-type', 'accept', 'mcp-protocol-version'].includes(lower)) issue(`/mcpServers/${serverId}/headers/${name}`, 'MCP header name is invalid or reserved.')
      if (typeof value === 'string' && hasControl(value)) issue(`/mcpServers/${serverId}/headers/${name}`, 'MCP header value contains control characters.')
    }
  }
  if (config.tls.enabled && (config.tls.certFile === null || config.tls.keyFile === null)) issue('/tls', 'TLS requires certFile and keyFile.')
  const loopbackEndpoint = /^(?:localhost|127\.0\.0\.1|\[::1\]):\d+$/u
  if (config.localExecutor && !loopbackEndpoint.test(config.localExecutor.address)) issue('/localExecutor/address', 'The local Executor requires a loopback address.')
  for (const [path, endpoint] of [['/executor', config.executor] as const, ...Object.entries(config.executors ?? {}).map(([id, value]) => [`/executors/${id}`, value] as const)]) {
    if (!loopbackEndpoint.test(endpoint.address) && endpoint.tls?.enabled !== true) issue(path, 'Remote Executors require TLS.')
    if (endpoint.tls?.enabled && ((endpoint.tls.certFile === undefined) !== (endpoint.tls.keyFile === undefined))) issue(path, 'Executor client certificate and key must be configured together.')
  }
  if (config.historyRetention.purgeMode === 'after_days' && config.historyRetention.purgeArchivedAfterDays === null) issue('/historyRetention', 'Automatic purge requires purgeArchivedAfterDays.')
  if (config.snapshot.pageSizeMax > 500 || config.snapshot.pageSizeDefault > config.snapshot.pageSizeMax) issue('/snapshot', 'Snapshot page sizes are inconsistent or exceed 500.')
  const projection = config.contextProjection
  if (projection?.snip !== undefined && projection.snip.retainedTokens > projection.snip.triggerTokens) issue('/contextProjection/snip', 'Retained tokens exceed the trigger.')
  if (projection?.microcompact !== undefined && projection.microcompact.projectedTokens > projection.microcompact.triggerTokens) issue('/contextProjection/microcompact', 'Projected tokens exceed the trigger.')
  if (projection?.contextCollapse !== undefined && projection.contextCollapse.projectedTokens > projection.contextCollapse.triggerTokens) issue('/contextProjection/contextCollapse', 'Projected tokens exceed the trigger.')
  const logPath = config.observability?.logs?.path
  if (logPath !== undefined && (isAbsolute(logPath) || win32.parse(logPath).root !== '' || normalize(logPath).split(/[\\/]/u).includes('..'))) issue('/observability/logs/path', 'Log path must stay inside the project root.')
  for (const field of ['extraRoots', 'exclude'] as const) {
    for (const [index, path] of (config.skills?.[field] ?? []).entries()) {
      if (isAbsolute(path) || win32.isAbsolute(path) || /^[A-Za-z]:/u.test(path) || path.split(/[\\/]/u).includes('..') || hasControl(path)) {
        issue(`/skills/${field}/${index}`, 'Skill paths must be relative to a Workspace and must not contain parent traversal.')
      }
    }
  }
  const verification = config.executive.verification.map((entry) => entry.id)
  if (new Set(verification).size !== verification.length) issue('/executive/verification', 'Verification IDs must be unique.')
  return result
}

function configuredModel(config: HarnessConfig, reference: string): HarnessConfig['providers'][string]['models'][string] | undefined {
  const separator = reference.indexOf('/')
  if (separator <= 0 || separator === reference.length - 1) return undefined
  return ownEntry(ownEntry(config.providers, reference.slice(0, separator))?.models, reference.slice(separator + 1))
}

function hasControl(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code <= 31 || code === 127) return true
  }
  return false
}

function effective(current: HarnessConfig, candidate: HarnessConfig): HarnessConfig {
  const hot = { ...candidate }
  delete hot.pairPath
  delete hot.persistence
  delete hot.observability
  delete hot.mcpServers
  delete hot.localExecutor
  delete hot.executors
  return {
    ...hot,
    listen: current.listen,
    tls: current.tls,
    database: current.database,
    executor: current.executor,
    ...(current.localExecutor === undefined ? {} : { localExecutor: current.localExecutor }),
    ...(current.executors === undefined ? {} : { executors: current.executors }),
    artifacts: current.artifacts,
    ...(current.pairPath === undefined ? {} : { pairPath: current.pairPath }),
    ...(current.persistence === undefined ? {} : { persistence: current.persistence }),
    ...(current.observability === undefined ? {} : { observability: current.observability }),
    ...(current.mcpServers === undefined ? {} : { mcpServers: current.mcpServers })
  }
}

/**
 * The settings whose values only take effect after a restart, as documented by 02A
 * `pending_restart`. Returns the changed setting names rather than a flag so a client can say
 * which ones are waiting.
 */
const RESTART_SETTINGS = ['listen', 'tls', 'database', 'executor', 'localExecutor', 'executors', 'artifacts', 'pairPath', 'persistence', 'observability', 'mcpServers'] as const

function restartPending(current: HarnessConfig, candidate: HarnessConfig): readonly string[] {
  return RESTART_SETTINGS.filter((key) => JSON.stringify(current[key]) !== JSON.stringify(candidate[key]))
}

/** Settings that changed and are live now, i.e. the changed settings that are not restart-only. */
function appliedHot(current: HarnessConfig, candidate: HarnessConfig): readonly string[] {
  const restartOnly = new Set<string>(RESTART_SETTINGS)
  return [...new Set([...Object.keys(current), ...Object.keys(candidate)])]
    .filter((key) => !restartOnly.has(key))
    .filter((key) => JSON.stringify(current[key as keyof HarnessConfig]) !== JSON.stringify(candidate[key as keyof HarnessConfig]))
    .sort()
}

function unsupportedSettings(config: HarnessConfig): Json[] {
  const warnings: Json[] = []
  for (const [providerId, provider] of Object.entries(config.providers)) {
    for (const modelId of Object.keys(provider.models)) {
      const web = resolveWebSearch(config, `${providerId}/${modelId}`)
      if (web.unavailable_reason !== null) warnings.push({ path: `/providers/${providerId}/models/${modelId}`, code: 'WEB_NATIVE_UNAVAILABLE',
        message: `Search mode ${web.mode} is not fully available for this model; native search support has not been declared.` })
    }
  }
  const warn = (path: string, message = 'This setting is accepted for existing files but does not control runtime behavior.'): void => {
    warnings.push({ path, code: 'CONFIG_NOT_IMPLEMENTED', message })
  }
  if (config.capabilityInput !== undefined) warn('/capabilityInput')
  if (config.contextProjection !== undefined) warn('/contextProjection')
  const retainedTail = 'Core keeps at least 5000 estimated tokens at complete message or tool-exchange boundaries; this legacy value does not change that threshold.'
  if (config.compaction?.preservedSegmentTokens !== undefined) warn('/compaction/preservedSegmentTokens', retainedTail)
  if (config.compaction?.preservedSegmentBytes !== undefined) warn('/compaction/preservedSegmentBytes', retainedTail)
  for (const [id, profile] of Object.entries(config.modelHarnessProfiles ?? {})) {
    const root = `/modelHarnessProfiles/${id}`
    warn(`${root}/context/segmentOrder`)
    warn(`${root}/semantics/structuredOutput`)
    warn(`${root}/semantics/toolDescriptionStyle`)
    warn(`${root}/semantics/recoveryConstraints/preserveReasoningState`)
    warn(`${root}/cache/segmentStability`)
    if (profile.ptc !== undefined) warn(`${root}/ptc`)
  }
  return warnings
}
