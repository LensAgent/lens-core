import { createReadStream, watch, type FSWatcher } from 'node:fs'
import { createHash } from 'node:crypto'
import { readFile, rename, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, normalize, resolve } from 'node:path'
import { applyEdits, modify, parse, printParseErrorCode, type ParseError } from 'jsonc-parser'
import { Value } from '@sinclair/typebox/value'
import { isModelReference, lensError } from '../../../../../packages/contracts/src/index.js'
import { digestBytes, digestJson } from '../../shared/codec.js'
import {
  configuredModelForReference,
  HarnessConfigSchema,
  modelReferenceForProviderModel,
  type HarnessConfig
} from './schema.js'

export interface SchemaIssue {
  readonly path: string
  readonly code: string
  readonly message: string
}

export interface ConfigDocument {
  readonly content: string | null
  readonly content_omitted: boolean
  readonly file_size_bytes: string
  readonly file_digest: string
  readonly active_config_digest: string
  readonly file_valid: boolean
  readonly validation_errors: readonly SchemaIssue[]
  readonly applied_hot: readonly string[]
  readonly pending_restart: readonly string[]
}

export type ConfigSemanticValidator = (config: Readonly<HarnessConfig>) => readonly SchemaIssue[]

const MAX_CONFIG_BYTES = 2 * 1024 * 1024
const RESTART_FIELDS = [
  'listen', 'tls', 'database', 'artifacts', 'persistence', 'observability', 'mcpServers', 'lspServers'
] as const
const REDACTED_SECRET = '<redacted>'
const CONFIG_FORMATTING = { insertSpaces: true, tabSize: 2, eol: '\n' } as const

export class ConfigRuntime {
  readonly #path: string
  #content = ''
  #fileDigest = digestBytes('')
  #effective!: HarnessConfig
  #activeDigest = digestJson({})
  #issues: readonly SchemaIssue[] = []
  #pendingRestart: readonly string[] = []
  #appliedHot: readonly string[] = []
  #fileValid = false
  #fileSize = 0
  #listeners = new Set<(config: Readonly<HarnessConfig>) => void>()
  #semanticValidators = new Set<ConfigSemanticValidator>()
  #watcher: FSWatcher | undefined
  #watchTimer: NodeJS.Timeout | undefined

  constructor(path: string) {
    this.#path = resolve(path)
  }

  async loadInitial(): Promise<void> {
    const file = await stat(this.#path)
    if (file.size > MAX_CONFIG_BYTES) {
      const measured = await measureFile(this.#path)
      this.#content = ''
      this.#fileSize = measured.byteLength
      this.#fileDigest = measured.digest
      this.#fileValid = false
      this.#issues = [{ path: '', code: 'config_file_too_large', message: 'Config exceeds 2 MiB.' }]
      throw lensError('CONFIG_INVALID', 'The Lens configuration is invalid.', 422, {
        details: { issue_count: 1 }
      })
    }
    const content = await readFile(this.#path, 'utf8')
    const result = this.validate(content)
    if (!result.valid || result.config === null) {
      throw lensError('CONFIG_INVALID', 'The Lens configuration is invalid.', 422, {
        details: { issue_count: result.errors.length }
      })
    }
    this.#content = content
    this.#fileSize = Buffer.byteLength(content)
    this.#fileDigest = digestBytes(content)
    this.#effective = result.config
    this.#activeDigest = digestJson(result.config)
    this.#fileValid = true
    this.#issues = []
  }

  get current(): Readonly<HarnessConfig> {
    return this.#effective
  }

  get activeDigest(): string {
    return this.#activeDigest
  }

  get fileDigest(): string {
    return this.#fileDigest
  }

  get pendingRestart(): readonly string[] {
    return this.#pendingRestart
  }

  get document(): ConfigDocument {
    return {
      content: this.#fileSize > MAX_CONFIG_BYTES ? null : redactConfigSecrets(this.#content),
      content_omitted: this.#fileSize > MAX_CONFIG_BYTES,
      file_size_bytes: String(this.#fileSize),
      file_digest: this.#fileDigest,
      active_config_digest: this.#activeDigest,
      file_valid: this.#fileValid,
      validation_errors: this.#issues,
      applied_hot: this.#appliedHot,
      pending_restart: this.#pendingRestart
    }
  }

  subscribe(listener: (config: Readonly<HarnessConfig>) => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  registerSemanticValidator(validator: ConfigSemanticValidator): () => void {
    const issues = validator(this.#effective)
    if (issues.length > 0) {
      throw lensError('CONFIG_INVALID', 'The Lens configuration is invalid.', 422, {
        details: { issue_count: issues.length }
      })
    }
    this.#semanticValidators.add(validator)
    return () => this.#semanticValidators.delete(validator)
  }

  startWatching(onReload: (valid: boolean) => void, onError: (error: unknown) => void): () => void {
    if (this.#watcher !== undefined) return () => this.stopWatching()
    this.#watcher = watch(this.#path, { persistent: false }, () => {
      if (this.#watchTimer !== undefined) clearTimeout(this.#watchTimer)
      this.#watchTimer = setTimeout(() => {
        void this.reloadFromDisk().then(onReload, onError)
      }, 50)
    })
    return () => this.stopWatching()
  }

  stopWatching(): void {
    if (this.#watchTimer !== undefined) clearTimeout(this.#watchTimer)
    this.#watchTimer = undefined
    this.#watcher?.close()
    this.#watcher = undefined
  }

  validate(content: string): {
    readonly valid: boolean
    readonly config: HarnessConfig | null
    readonly normalizedDigest: string | null
    readonly errors: readonly SchemaIssue[]
  } {
    if (Buffer.byteLength(content) > MAX_CONFIG_BYTES) {
      return {
        valid: false,
        config: null,
        normalizedDigest: null,
        errors: [{ path: '', code: 'config_file_too_large', message: 'Config exceeds 2 MiB.' }]
      }
    }
    const parseErrors: ParseError[] = []
    const value: unknown = parse(content, parseErrors, { allowTrailingComma: true, disallowComments: false })
    if (parseErrors.length > 0) {
      return {
        valid: false,
        config: null,
        normalizedDigest: null,
        errors: parseErrors.map((error) => ({
          path: `$@${error.offset}`,
          code: printParseErrorCode(error.error),
          message: `JSONC parse error at byte ${error.offset}.`
        }))
      }
    }
    const schemaErrors = [...Value.Errors(HarnessConfigSchema, value)].map((error) => ({
      path: error.path,
      code: String(error.type),
      message: error.message
    }))
    const semanticErrors = Value.Check(HarnessConfigSchema, value)
      ? [
          ...validateSemantics(value),
          ...[...this.#semanticValidators].flatMap((validator) => validator(value))
        ]
      : []
    const errors = [...schemaErrors, ...semanticErrors]
    if (errors.length > 0) return { valid: false, config: null, normalizedDigest: null, errors }
    const config = value as HarnessConfig
    return { valid: true, config, normalizedDigest: digestJson(config), errors: [] }
  }

  async replace(content: string, expectedFileDigest: string): Promise<ConfigDocument> {
    if (expectedFileDigest !== this.#fileDigest) {
      throw lensError('CONFIG_CONFLICT', 'The configuration file changed.', 409)
    }
    const persistedContent = restoreRedactedSecrets(content, this.#effective)
    const result = this.validate(persistedContent)
    if (!result.valid || result.config === null) {
      throw lensError('CONFIG_INVALID', 'The Lens configuration is invalid.', 422, {
        details: { issue_count: result.errors.length }
      })
    }
    const temporary = `${this.#path}.${process.pid}.tmp`
    await writeFile(temporary, persistedContent, 'utf8')
    await rename(temporary, this.#path)
    this.#applyCandidate(persistedContent, result.config)
    return this.document
  }

  async reloadFromDisk(): Promise<boolean> {
    const file = await stat(this.#path)
    if (file.size > MAX_CONFIG_BYTES) {
      const measured = await measureFile(this.#path)
      this.#content = ''
      this.#fileSize = measured.byteLength
      this.#fileDigest = measured.digest
      this.#fileValid = false
      this.#issues = [{ path: '', code: 'config_file_too_large', message: 'Config exceeds 2 MiB.' }]
      return false
    }
    const content = await readFile(this.#path, 'utf8')
    if (digestBytes(content) === this.#fileDigest) return this.#fileValid
    const result = this.validate(content)
    this.#content = content
    this.#fileSize = file.size
    this.#fileDigest = digestBytes(content)
    if (!result.valid || result.config === null) {
      this.#fileValid = false
      this.#issues = result.errors
      return false
    }
    this.#applyCandidate(content, result.config)
    return true
  }

  #applyCandidate(content: string, candidate: HarnessConfig): void {
    const old = this.#effective
    const pending = RESTART_FIELDS.filter((field) => digestJson(old[field]) !== digestJson(candidate[field]))
    const effective = { ...candidate }
    for (const field of pending) {
      Object.assign(effective, { [field]: old[field] })
    }
    this.#content = content
    this.#fileSize = Buffer.byteLength(content)
    this.#fileDigest = digestBytes(content)
    this.#effective = effective
    this.#activeDigest = digestJson(effective)
    this.#fileValid = true
    this.#issues = []
    this.#pendingRestart = pending
    this.#appliedHot = Object.keys(candidate).filter(
      (field) => !RESTART_FIELDS.includes(field as (typeof RESTART_FIELDS)[number])
    )
    for (const listener of this.#listeners) listener(effective)
  }
}

function redactConfigSecrets(content: string): string {
  const value: unknown = parse(content)
  const providers = recordValue(recordValue(value)?.providers)
  let redacted = content
  if (providers !== null) {
    for (const [providerId, providerValue] of Object.entries(providers)) {
      const options = recordValue(recordValue(providerValue)?.options)
      if (typeof options?.apiKey !== 'string') continue
      redacted = applyEdits(redacted, modify(
        redacted,
        ['providers', providerId, 'options', 'apiKey'],
        REDACTED_SECRET,
        { formattingOptions: CONFIG_FORMATTING }
      ))
    }
  }
  const mcpServers = recordValue(recordValue(value)?.mcpServers)
  if (mcpServers !== null) {
    for (const [serverId, serverValue] of Object.entries(mcpServers)) {
      const headers = recordValue(recordValue(serverValue)?.headers)
      if (headers === null) continue
      for (const [headerName, headerValue] of Object.entries(headers)) {
        if (typeof headerValue !== 'string') continue
        redacted = applyEdits(redacted, modify(
          redacted,
          ['mcpServers', serverId, 'headers', headerName],
          REDACTED_SECRET,
          { formattingOptions: CONFIG_FORMATTING }
        ))
      }
    }
  }
  return redacted
}

function restoreRedactedSecrets(content: string, current: Readonly<HarnessConfig>): string {
  const value: unknown = parse(content)
  const providers = recordValue(recordValue(value)?.providers)
  let restored = content
  if (providers !== null) {
    for (const [providerId, providerValue] of Object.entries(providers)) {
      const options = recordValue(recordValue(providerValue)?.options)
      if (options?.apiKey !== REDACTED_SECRET) continue
      const existing = current.providers[providerId]?.options.apiKey
      if (typeof existing !== 'string') continue
      restored = applyEdits(restored, modify(
        restored,
        ['providers', providerId, 'options', 'apiKey'],
        existing,
        { formattingOptions: CONFIG_FORMATTING }
      ))
    }
  }
  const mcpServers = recordValue(recordValue(value)?.mcpServers)
  if (mcpServers !== null) {
    for (const [serverId, serverValue] of Object.entries(mcpServers)) {
      const headers = recordValue(recordValue(serverValue)?.headers)
      const currentHeaders = current.mcpServers?.[serverId]?.headers
      if (headers === null || currentHeaders === undefined) continue
      for (const [headerName, headerValue] of Object.entries(headers)) {
        if (headerValue !== REDACTED_SECRET) continue
        const existing = currentHeaders[headerName]
        if (typeof existing !== 'string') continue
        restored = applyEdits(restored, modify(
          restored,
          ['mcpServers', serverId, 'headers', headerName],
          existing,
          { formattingOptions: CONFIG_FORMATTING }
        ))
      }
    }
  }
  return restored
}

function recordValue(value: unknown): Readonly<Record<string, unknown>> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Readonly<Record<string, unknown>>
    : null
}

function validateSemantics(config: HarnessConfig): readonly SchemaIssue[] {
  const issues: SchemaIssue[] = []
  for (const [serverId, server] of Object.entries(config.mcpServers ?? {})) {
    let endpoint: URL | null = null
    try {
      endpoint = new URL(server.endpoint)
    } catch {
      issues.push({
        path: `/mcpServers/${serverId}/endpoint`,
        code: 'mcp_endpoint_url',
        message: 'MCP endpoint must be an absolute HTTP or HTTPS URL.'
      })
    }
    if (endpoint !== null && !['http:', 'https:'].includes(endpoint.protocol)) {
      issues.push({
        path: `/mcpServers/${serverId}/endpoint`,
        code: 'mcp_endpoint_protocol',
        message: 'MCP endpoint must use HTTP or HTTPS.'
      })
    }
    if (endpoint !== null && (endpoint.username.length > 0 || endpoint.password.length > 0)) {
      issues.push({
        path: `/mcpServers/${serverId}/endpoint`,
        code: 'mcp_endpoint_credentials',
        message: 'MCP endpoint must not contain URL credentials.'
      })
    }
    for (const [headerName, headerValue] of Object.entries(server.headers ?? {})) {
      const lower = headerName.toLowerCase()
      if (lower === 'content-type' || lower === 'accept' || lower === 'mcp-protocol-version'
        || lower === 'mcp-method' || lower === 'mcp-name' || lower.startsWith('mcp-param-')) {
        issues.push({
          path: `/mcpServers/${serverId}/headers/${headerName}`,
          code: 'mcp_reserved_header',
          message: 'MCP transport headers are reserved.'
        })
      }
      if (typeof headerValue === 'string' && hasAsciiControlCharacter(headerValue)) {
        issues.push({
          path: `/mcpServers/${serverId}/headers/${headerName}`,
          code: 'mcp_header_value',
          message: 'MCP header values must not contain ASCII control characters.'
        })
      }
    }
  }
  for (const providerId of Object.keys(config.providers)) {
    if (!/^[a-z0-9][a-z0-9._-]{0,127}$/.test(providerId)) {
      issues.push({ path: `/providers/${providerId}`, code: 'provider_id', message: 'Invalid provider ID.' })
    }
  }
  const profileIds = new Set(Object.keys(config.modelHarnessProfiles ?? {}))
  for (const profileId of profileIds) {
    if (!/^[a-z0-9][a-z0-9._-]{0,127}$/.test(profileId)) {
      issues.push({
        path: `/modelHarnessProfiles/${profileId}`,
        code: 'model_harness_profile_id',
        message: 'Invalid Model Harness Profile ID.'
      })
    }
  }
  for (const [providerId, provider] of Object.entries(config.providers)) {
    for (const [modelId, model] of Object.entries(provider.models)) {
      const modelReference = modelReferenceForProviderModel(providerId, modelId)
      if (!isModelReference(modelReference)) {
        issues.push({
          path: `/providers/${providerId}/models/${modelId}`,
          code: 'model_map_ref',
          message: 'Provider model key must form a valid provider/model reference.'
        })
      }
      if (model.harnessProfile !== undefined && !profileIds.has(model.harnessProfile)) {
        issues.push({
          path: `/providers/${providerId}/models/${modelId}/harnessProfile`,
          code: 'model_harness_profile_not_found',
          message: `Unknown Model Harness Profile: ${model.harnessProfile}`
        })
      }
    }
  }
  for (const [profileId, profile] of Object.entries(config.modelHarnessProfiles ?? {})) {
    if (!profile.effort.allowed.includes(profile.effort.default)) {
      issues.push({
        path: `/modelHarnessProfiles/${profileId}/effort/default`,
        code: 'model_harness_profile_effort',
        message: 'The default effort must be present in the allowed effort list.'
      })
    }
  }
  for (const [roleName, role] of Object.entries(config.roles)) {
    const isAgentRole = roleName === 'agent' || roleName === 'subagent'
    if (isAgentRole && (role.policyPreset === null || config.policyPresets[role.policyPreset] === undefined)) {
      issues.push({
        path: `/roles/${roleName}/policyPreset`,
        code: 'role_policy_preset_not_found',
        message: 'Agent and Subagent roles must reference an existing Policy preset.'
      })
    }
    if ((roleName === 'agent' || roleName === 'subagent' || roleName === 'compactor')
      && role.contextStrategy !== 'default') {
      issues.push({
        path: `/roles/${roleName}/contextStrategy`,
        code: 'role_context_strategy',
        message: 'The v1 Context Strategy must be default.'
      })
    }
    if (roleName === 'compactor' && (role.policyPreset !== null || role.capabilities.length > 0)) {
      issues.push({
        path: `/roles/${roleName}`,
        code: 'role_fields_not_empty',
        message: 'Compactor policyPreset must be null and capabilities must be empty.'
      })
    }
    if (roleName === 'auto-review' && (role.policyPreset !== null
      || role.capabilities.length > 0 || role.contextStrategy !== null)) {
      issues.push({
        path: `/roles/${roleName}`,
        code: 'role_fields_not_empty',
        message: 'Auto Review policyPreset/capabilities/contextStrategy must be empty.'
      })
    }
    const refs: readonly (readonly [string, string])[] = [
      ['model', role.model],
      ...role.providerRouting.fallback.map((ref, index) => [`providerRouting/fallback/${index}`, ref] as const)
    ]
    if (new Set(role.providerRouting.fallback).size !== role.providerRouting.fallback.length) {
      issues.push({
        path: `/roles/${roleName}/providerRouting/fallback`,
        code: 'fallback_duplicate',
        message: 'Fallback model references must be unique.'
      })
    }
    for (const [field, ref] of refs) {
      if (!isModelReference(ref)) {
        issues.push({ path: `/roles/${roleName}/${field}`, code: 'model_ref', message: `Invalid model reference: ${ref}` })
      } else if (configuredModelForReference(config, ref) === undefined) {
        issues.push({ path: `/roles/${roleName}/${field}`, code: 'model_not_found', message: `Unknown model reference: ${ref}` })
      } else if (!allowedEffortsForModel(config, ref).includes(role.modelReasoningEffort)) {
        issues.push({
          path: `/roles/${roleName}/modelReasoningEffort`,
          code: 'role_reasoning_effort',
          message: `The reasoning effort is not allowed for ${ref}.`
        })
      }
    }
  }
  for (const [profileId, profile] of Object.entries(config.agentProfiles ?? {})) {
    const basePath = `/agentProfiles/${profileId}`
    if (profile.policyPreset === null || config.policyPresets[profile.policyPreset] === undefined) {
      issues.push({
        path: `${basePath}/policyPreset`,
        code: 'agent_profile_policy_preset_not_found',
        message: 'Agent Profiles must reference an existing Policy preset.'
      })
    }
    if (profile.contextStrategy !== 'default') {
      issues.push({
        path: `${basePath}/contextStrategy`,
        code: 'agent_profile_context_strategy',
        message: 'The v1 Agent Profile Context Strategy must be default.'
      })
    }
    const refs: readonly (readonly [string, string])[] = [
      ['model', profile.model],
      ...profile.providerRouting.fallback.map((ref, index) => [`providerRouting/fallback/${index}`, ref] as const)
    ]
    if (new Set(profile.providerRouting.fallback).size !== profile.providerRouting.fallback.length) {
      issues.push({
        path: `${basePath}/providerRouting/fallback`,
        code: 'agent_profile_fallback_duplicate',
        message: 'Agent Profile fallback model references must be unique.'
      })
    }
    for (const [field, ref] of refs) {
      if (!isModelReference(ref)) {
        issues.push({ path: `${basePath}/${field}`, code: 'agent_profile_model_ref', message: `Invalid model reference: ${ref}` })
      } else if (configuredModelForReference(config, ref) === undefined) {
        issues.push({ path: `${basePath}/${field}`, code: 'agent_profile_model_not_found', message: `Unknown model reference: ${ref}` })
      } else if (!allowedEffortsForModel(config, ref).includes(profile.modelReasoningEffort)) {
        issues.push({
          path: `${basePath}/modelReasoningEffort`,
          code: 'agent_profile_reasoning_effort',
          message: `The reasoning effort is not allowed for ${ref}.`
        })
      }
    }
  }
  if (config.tls.enabled && (config.tls.certFile === null || config.tls.keyFile === null)) {
    issues.push({ path: '/tls', code: 'tls_files', message: 'TLS requires certFile and keyFile.' })
  }
  if (config.historyRetention.purgeMode === 'after_days' && config.historyRetention.purgeArchivedAfterDays === null) {
    issues.push({ path: '/historyRetention', code: 'purge_days', message: 'after_days requires a positive day count.' })
  }
  const logPath = config.observability?.logs?.path
  if (logPath !== undefined && !isWorkspaceRelativeFile(logPath)) {
    issues.push({
      path: '/observability/logs/path',
      code: 'observability_log_path',
      message: 'The observability log path must be a workspace-relative file without parent traversal.'
    })
  }
  for (const presetName of Object.keys(config.policyPresets)) {
    if (Buffer.byteLength(presetName, 'utf8') > 1024) {
      issues.push({
        path: `/policyPresets/${presetName}`,
        code: 'policy_preset_name',
        message: 'Policy preset names cannot exceed 1024 UTF-8 bytes.'
      })
    }
  }
  const verificationIds = config.executive.verification.map((item) => item.id)
  if (new Set(verificationIds).size !== verificationIds.length) {
    issues.push({
      path: '/executive/verification',
      code: 'verification_id_duplicate',
      message: 'Verification IDs must be unique.'
    })
  }
  if (config.snapshot.pageSizeMax > 500) {
    issues.push({ path: '/snapshot/pageSizeMax', code: 'page_size_max', message: 'pageSizeMax cannot exceed 500.' })
  }
  if (config.snapshot.pageSizeDefault > config.snapshot.pageSizeMax) {
    issues.push({
      path: '/snapshot/pageSizeDefault', code: 'page_size_default',
      message: 'pageSizeDefault cannot exceed pageSizeMax.'
    })
  }
  const projection = config.contextProjection
  if (projection?.snip !== undefined && projection.snip.retainedTokens > projection.snip.triggerTokens) {
    issues.push({
      path: '/contextProjection/snip/retainedTokens', code: 'projection_budget_order',
      message: 'snip.retainedTokens cannot exceed snip.triggerTokens.'
    })
  }
  if (projection?.microcompact !== undefined
    && projection.microcompact.projectedTokens > projection.microcompact.triggerTokens) {
    issues.push({
      path: '/contextProjection/microcompact/projectedTokens', code: 'projection_budget_order',
      message: 'microcompact.projectedTokens cannot exceed microcompact.triggerTokens.'
    })
  }
  if (projection?.contextCollapse !== undefined
    && projection.contextCollapse.projectedTokens > projection.contextCollapse.triggerTokens) {
    issues.push({
      path: '/contextProjection/contextCollapse/projectedTokens', code: 'projection_budget_order',
      message: 'contextCollapse.projectedTokens cannot exceed contextCollapse.triggerTokens.'
    })
  }
  return issues
}

function hasAsciiControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

function isWorkspaceRelativeFile(value: string): boolean {
  if (isAbsolute(value) || /^[A-Za-z]:[\\/]/u.test(value) || value.startsWith('\\\\')) return false
  if (value.split(/[\\/]+/u).includes('..')) return false
  const normalized = normalize(value)
  return normalized !== '.' && normalized.length > 0
}

function allowedEffortsForModel(config: HarnessConfig, reference: string): readonly string[] {
  const model = configuredModelForReference(config, reference)
  if (model?.harnessProfile === undefined) return ['low', 'medium', 'high']
  return config.modelHarnessProfiles?.[model.harnessProfile]?.effort.allowed ?? []
}

async function measureFile(path: string): Promise<{ readonly byteLength: number; readonly digest: string }> {
  const hash = createHash('sha256')
  let byteLength = 0
  for await (const chunk of createReadStream(path)) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    byteLength += bytes.byteLength
    hash.update(bytes)
  }
  return { byteLength, digest: `sha256:${hash.digest('hex')}` }
}

export function resolveConfigPath(workspaceRoot: string, configPath: string): string {
  return resolve(dirname(resolve(workspaceRoot, configPath)), configPath.split(/[\\/]/).at(-1) ?? configPath)
}
