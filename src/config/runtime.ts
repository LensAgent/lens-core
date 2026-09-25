import { createHash, randomUUID } from 'node:crypto'
import { watch, type FSWatcher } from 'node:fs'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, normalize, resolve } from 'node:path'
import { Ajv, type ErrorObject, type ValidateFunction } from 'ajv'
import { canonicalize } from 'json-canonicalize'
import { parse, type ParseError } from 'jsonc-parser'
import { fail, type Json } from '../core/domain.js'
import { ConfigSchema, type HarnessConfig } from './schema.js'
import { modelReasoningEfforts } from '../runtime/profile.js'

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
  readonly applied_hot: readonly string[]
  readonly pending_restart: readonly string[]
}

export class ConfigRuntime {
  readonly path: string
  readonly #validate: ValidateFunction<HarnessConfig>
  #snapshot: ConfigSnapshot | undefined
  #watcher: FSWatcher | undefined
  #reloadTail: Promise<void> = Promise.resolve()

  constructor(root: string, path = 'config/lens.jsonc') {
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
      fail('CONFIG_INVALID', 503, 'The configuration file could not be read.', { reason: message(error) })
    }
    const previous = this.#snapshot
    const fileDigest = hash(source)
    if (previous?.fileDigest === fileDigest) return previous
    const candidate = this.parse(source)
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
    return next
  }

  parse(source: string): HarnessConfig {
    const errors: ParseError[] = []
    const document = parse(source, errors, { allowTrailingComma: true }) as unknown
    if (errors.length > 0 || !this.#validate(document)) {
      fail('CONFIG_INVALID', 400, 'The configuration is invalid.', { issues: issues(errors, this.#validate.errors) })
    }
    const semantic = semanticIssues(document)
    if (semantic.length > 0) fail('CONFIG_INVALID', 400, 'The configuration is invalid.', { issues: semantic })
    // Migrate the two former checklist names without advertising executable aliases.
    for (const role of Object.values(document.roles)) {
      role.capabilities = [...new Set(role.capabilities.filter((id) => id !== 'compact').map((id) => id === 'slash_command_list' || id === 'slash_command_run' ? 'slash_command' : id === 'update_plan' || id === 'update_todo' ? 'todo' : id))]
    }
    for (const preset of Object.values(document.policyPresets)) {
      const policies = preset.capabilities
      const previous = policies.update_todo ?? policies.update_plan
      if (policies.todo === undefined && previous !== undefined) policies.todo = previous
      const slashPolicy = policies.slash_command_run ?? policies.slash_command_list
      if (policies.slash_command === undefined && slashPolicy !== undefined) policies.slash_command = slashPolicy
      delete policies.compact
      delete policies.slash_command_list
      delete policies.slash_command_run
      delete policies.update_plan
      delete policies.update_todo
    }
    return document
  }

  validate(source: string): { readonly valid: boolean; readonly normalized_digest: string | null; readonly errors: readonly Json[] } {
    try {
      const config = this.parse(source)
      return { valid: true, normalized_digest: hash(canonicalize(config)), errors: [] }
    } catch (error) {
      return { valid: false, normalized_digest: null, errors: validationDetails(error) }
    }
  }

  replace(source: string, expectedFileDigest: string): Promise<ConfigSnapshot> {
    if (expectedFileDigest !== this.current.fileDigest) fail('CONFIG_CONFLICT', 409, 'The configuration file changed.')
    // Resolved against the file, because the document the client edited was rendered from the file.
    // Using the effective config would fail to restore a secret belonging to a restart-only setting
    // that has been saved but not yet applied -- the placeholder would be written as the value.
    const persisted = restoreSecrets(source, this.current.fileConfig)
    this.parse(persisted)
    const operation = this.#reloadTail.then(async () => {
      const temporary = `${this.path}.${process.pid}.${randomUUID()}.tmp`
      await writeFile(temporary, persisted, 'utf8')
      await rename(temporary, this.path)
      return this.load()
    })
    this.#reloadTail = operation.then(() => undefined, () => undefined)
    return operation
  }

  start(onChange: (snapshot: ConfigSnapshot) => void): void {
    this.#watcher = watch(dirname(this.path), (_event, filename) => {
      if (filename !== null && filename !== basename(this.path)) return
      this.#reloadTail = this.#reloadTail.then(async () => {
        try {
          const previous = this.current
          const next = await this.load()
          if (next !== previous) onChange(next)
        } catch (error) {
          const current = this.current
          const source = await readFile(this.path, 'utf8').catch(() => '')
          const next: ConfigSnapshot = {
            ...current,
            fileDigest: hash(source),
            metadataRevision: current.metadataRevision + 1,
            error: message(error)
          }
          this.#snapshot = next
          onChange(next)
        }
      })
    })
  }

  close(): void {
    this.#watcher?.close()
    this.#watcher = undefined
  }

  publicConfig(): Json {
    return redact(this.current.config) as Json
  }

  /** The file as a client should see it: every saved setting, with secrets redacted. */
  publicFileConfig(): Json {
    return redact(this.current.fileConfig) as Json
  }

  document(): ConfigDocument {
    const snapshot = this.current
    // Rendered from the file, not the effective config, so a restart-only setting that has been
    // saved is visible and survives the next read/modify/write.
    const content = snapshot.error === null ? `${JSON.stringify(this.publicFileConfig(), null, 2)}\n` : null
    return {
      content,
      content_omitted: content === null,
      // Documented as a decimal string, like the revisions, so a client never has to guess
      // whether a large size arrived as a number.
      file_size_bytes: String(content === null ? 0 : Buffer.byteLength(content)),
      file_digest: snapshot.fileDigest,
      active_config_digest: snapshot.digest,
      file_valid: snapshot.error === null,
      // `SchemaIssue` carries a path and a stable code beside the message.
      validation_errors: snapshot.error === null
        ? []
        : [{ path: '/', code: 'CONFIG_INVALID', message: snapshot.error }],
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

function redact(value: unknown, key = '', headerValue = false): unknown {
  if (typeof value === 'string' && (key === 'apiKey' || headerValue)) return '[redacted]'
  if (Array.isArray(value)) return value.map((entry) => redact(entry, '', headerValue))
  if (typeof value !== 'object' || value === null) return value
  return Object.fromEntries(Object.entries(value).map(([entryKey, entry]) => [
    entryKey,
    redact(entry, entryKey, headerValue || key === 'headers')
  ]))
}

function restoreSecrets(source: string, current: HarnessConfig): string {
  const candidate = parse(source) as unknown
  if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) return source
  let changed = false
  const document = candidate as Record<string, unknown>
  const providers = record(document.providers)
  for (const [providerId, provider] of Object.entries(providers ?? {})) {
    const options = record(record(provider)?.options)
    if (options?.apiKey !== '[redacted]') continue
    const existing = current.providers[providerId]?.options.apiKey
    if (existing !== undefined) {
      options.apiKey = existing
      changed = true
    }
  }
  const servers = record(document.mcpServers)
  for (const [serverId, server] of Object.entries(servers ?? {})) {
    const headers = record(record(server)?.headers)
    if (headers === null) continue
    for (const [name, value] of Object.entries(headers)) {
      if (value !== '[redacted]') continue
      const existing = current.mcpServers?.[serverId]?.headers?.[name]
      if (existing !== undefined) {
        headers[name] = existing
        changed = true
      }
    }
  }
  return changed ? `${JSON.stringify(document, null, 2)}\n` : source
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null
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
    if (provider.adapter === '@ai-sdk/openai-compatible' && provider.options.baseURL === undefined) issue(`/providers/${providerId}/options/baseURL`, 'OpenAI-compatible providers require baseURL.')
    for (const [modelId, model] of Object.entries(provider.models)) {
      if (modelReasoningEfforts(config, `${providerId}/${modelId}`).length === 0) issue(`/providers/${providerId}/models/${modelId}/reasoningEfforts`, 'Declare reasoningEfforts on the Model or its Provider.')
      if (modelId.length === 0 || modelId.includes('\n')) issue(`/providers/${providerId}/models/${modelId}`, 'Model ID is invalid.')
      if (model.harnessProfile !== undefined && !profiles.has(model.harnessProfile)) issue(`/providers/${providerId}/models/${modelId}/harnessProfile`, 'Model Harness Profile does not exist.')
      if (provider.adapter === '@ai-sdk/openai-compatible' && model.harnessProfile !== undefined && config.modelHarnessProfiles?.[model.harnessProfile]?.semantics.reasoningStateRoundTrip === 'required') {
        issue(`/providers/${providerId}/models/${modelId}/harnessProfile`, 'This adapter cannot guarantee required reasoning state round trips.')
      }
      const cache = model.promptCache ?? provider.promptCache
      if (cache !== undefined) {
        const path = `/providers/${providerId}/models/${modelId}/promptCache`
        if ((cache.mode === 'anthropic' && provider.adapter !== '@ai-sdk/anthropic') || (cache.mode === 'openai-explicit' && provider.adapter !== '@ai-sdk/openai')) issue(path, 'Cache mode must match the Provider adapter.')
        if (cache.ttl !== undefined && !((cache.mode === 'anthropic' && cache.ttl !== '30m') || (cache.mode === 'openai-explicit' && cache.ttl === '30m'))) issue(path, 'Cache TTL must match an explicit cache mode.')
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
    if (role.modelReasoningEffort === null) issue(`/roles/${roleName}/modelReasoningEffort`, 'Role reasoning effort is required.')
    else if (model !== undefined && role.model !== null) {
      if (!modelReasoningEfforts(config, role.model).includes(role.modelReasoningEffort)) issue(`/roles/${roleName}/modelReasoningEffort`, 'Select an effort from the Model or Provider reasoningEfforts.')
    }
    if (agentRole && (role.policyPreset === null || config.policyPresets[role.policyPreset] === undefined)) issue(`/roles/${roleName}/policyPreset`, 'Agent roles require an existing Policy preset.')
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
  const executorTls = config.executor.tls
  if (executorTls?.enabled === true && ((executorTls.certFile === undefined) !== (executorTls.keyFile === undefined))) issue('/executor/tls', 'Executor client certificate and key must be configured together.')
  if (config.historyRetention.purgeMode === 'after_days' && config.historyRetention.purgeArchivedAfterDays === null) issue('/historyRetention', 'Automatic purge requires purgeArchivedAfterDays.')
  if (config.snapshot.pageSizeMax > 500 || config.snapshot.pageSizeDefault > config.snapshot.pageSizeMax) issue('/snapshot', 'Snapshot page sizes are inconsistent or exceed 500.')
  const projection = config.contextProjection
  if (projection?.snip !== undefined && projection.snip.retainedTokens > projection.snip.triggerTokens) issue('/contextProjection/snip', 'Retained tokens exceed the trigger.')
  if (projection?.microcompact !== undefined && projection.microcompact.projectedTokens > projection.microcompact.triggerTokens) issue('/contextProjection/microcompact', 'Projected tokens exceed the trigger.')
  if (projection?.contextCollapse !== undefined && projection.contextCollapse.projectedTokens > projection.contextCollapse.triggerTokens) issue('/contextProjection/contextCollapse', 'Projected tokens exceed the trigger.')
  const logPath = config.observability?.logs?.path
  if (logPath !== undefined && (isAbsolute(logPath) || normalize(logPath).split(/[\\/]/u).includes('..'))) issue('/observability/logs/path', 'Log path must stay inside the project root.')
  const verification = config.executive.verification.map((entry) => entry.id)
  if (new Set(verification).size !== verification.length) issue('/executive/verification', 'Verification IDs must be unique.')
  return result
}

function configuredModel(config: HarnessConfig, reference: string): HarnessConfig['providers'][string]['models'][string] | undefined {
  const separator = reference.indexOf('/')
  if (separator <= 0 || separator === reference.length - 1) return undefined
  return config.providers[reference.slice(0, separator)]?.models[reference.slice(separator + 1)]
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
  delete hot.lspServers
  return {
    ...hot,
    listen: current.listen,
    tls: current.tls,
    database: current.database,
    executor: current.executor,
    artifacts: current.artifacts,
    ...(current.pairPath === undefined ? {} : { pairPath: current.pairPath }),
    ...(current.persistence === undefined ? {} : { persistence: current.persistence }),
    ...(current.observability === undefined ? {} : { observability: current.observability }),
    ...(current.mcpServers === undefined ? {} : { mcpServers: current.mcpServers }),
    ...(current.lspServers === undefined ? {} : { lspServers: current.lspServers })
  }
}

/**
 * The settings whose values only take effect after a restart, as documented by 02A
 * `pending_restart`. Returns the changed setting names rather than a flag so a client can say
 * which ones are waiting.
 */
const RESTART_SETTINGS = ['listen', 'tls', 'database', 'executor', 'artifacts', 'pairPath', 'persistence', 'observability', 'mcpServers', 'lspServers'] as const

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
