import { createHash, randomUUID } from 'node:crypto'
import { watch, type FSWatcher } from 'node:fs'
import { chmod, readFile, rename, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, normalize, resolve } from 'node:path'
import { Ajv, type ErrorObject, type ValidateFunction } from 'ajv'
import { canonicalize } from 'json-canonicalize'
import { parse, type ParseError } from 'jsonc-parser'
import { fail, type Json } from '../core/domain.js'
import { ConfigSchema, type HarnessConfig } from './schema.js'
import { modelReasoningEfforts } from '../runtime/profile.js'

/** Owner-only, because `providers.<id>.options.apiKey` and MCP headers may hold credentials verbatim. */
const CONFIG_FILE_MODE = 0o600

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

  /** Kept because `systemPrompt.path` resolves against it, like `database.path` and the rest. */
  readonly #root: string
  /**
   * Filenames in the config directory whose change should reload the config.
   *
   * The watcher watches the directory, so it sees every write in it -- `pair.json`, save temporaries, editor
   * backups -- and narrowing to the config file is what stopped those causing pointless reloads. Once a
   * prompt can live in its own file that filter became too narrow: a prompt edit was filtered out before
   * `load()` ran, so the new text sat on disk until something unrelated touched `lens.jsonc`.
   */
  #watchedNames: ReadonlySet<string>

  constructor(root: string, path = 'config/lens.jsonc') {
    this.#root = root
    this.path = resolve(root, path)
    this.#watchedNames = new Set([basename(this.path)])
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
    // Prompt files are read before the short-circuit and folded into the digest, so editing one is a config
    // change like any other. Digesting only `lens.jsonc` would mean a prompt edit was invisible: the watcher
    // fires for the whole config directory, `load()` would find the same digest and return the old snapshot,
    // and the new prompt would sit on disk doing nothing until something unrelated touched the config.
    const prompts = await this.#readPromptFiles(source)
    // Refreshed before the short-circuit, so a config that newly names a prompt file starts being watched
    // even when nothing else about it changed.
    this.#watchedNames = this.#promptWatchNames(source)
    const fileDigest = hash([source, ...prompts.values()].join('\u0000'))
    if (previous?.fileDigest === fileDigest) return previous
    const candidate = this.parse(source)
    // Inlined into the effective config only. `fileConfig` keeps `path`, because that is what `document()`
    // renders and what a client writes back -- inline the text there and a read/modify/write would replace
    // the reference with nine thousand characters of prose, exactly the round-trip loss this avoids.
    const resolved = inlinePrompts(candidate, prompts)
    const config = previous === undefined ? resolved : effective(previous.config, resolved)
    const next: ConfigSnapshot = {
      config,
      fileConfig: candidate,
      digest: hash(canonicalize(config)),
      fileDigest,
      metadataRevision: (previous?.metadataRevision ?? 0) + 1,
      // Compared against the resolved form, so a profile is not reported as changed on every load purely
      // because one side holds a path and the other the text it points at.
      pendingRestart: previous === undefined ? [] : restartPending(previous.config, resolved),
      appliedHot: previous === undefined ? [] : appliedHot(previous.config, resolved),
      error: null
    }
    this.#snapshot = next
    return next
  }

  /**
   * Reads every `systemPrompt.path` the document names, keyed by profile id.
   *
   * Deliberately lenient about the document: this runs before validation, because the digest it feeds has to
   * be computed before the short-circuit that would skip validation entirely. A source that does not parse
   * yields no prompts and the normal validation path reports why.
   *
   * Strict about the files, though. A named prompt that cannot be read is a configuration error and not an
   * empty prompt: an Agent silently reduced to no instructions is far worse than a Server that refuses to
   * load and says which file it wanted.
   */
  async #readPromptFiles(source: string): Promise<ReadonlyMap<string, string>> {
    const result = new Map<string, string>()
    const candidate = parse(source, [], { allowTrailingComma: true }) as unknown
    const profiles = record(record(candidate)?.modelHarnessProfiles)
    for (const [profileId, profile] of Object.entries(profiles ?? {})) {
      const promptPath = record(record(profile)?.systemPrompt)?.path
      if (typeof promptPath !== 'string' || promptPath.length === 0) continue
      // Containment is enforced by `semanticIssues`, but that runs after this, so the check is repeated here
      // rather than trusted: this is the code that opens the file.
      if (isAbsolute(promptPath) || normalize(promptPath).split(/[\\/]/u).includes('..')) {
        fail('CONFIG_INVALID', 400, `System prompt path for ${profileId} must stay inside the install root.`)
      }
      const full = resolve(this.#root, promptPath)
      let text: string
      try {
        text = await readFile(full, 'utf8')
      } catch (error) {
        fail('CONFIG_INVALID', 400, `System prompt file ${promptPath} for ${profileId} could not be read.`, { reason: message(error) })
      }
      // Checked outside the catch so an empty-file refusal is not mistaken for a read failure and reported
      // with the wrong reason.
      if (text.trim().length === 0) fail('CONFIG_INVALID', 400, `System prompt file ${promptPath} for ${profileId} is empty.`)
      result.set(profileId, text)
    }
    return result
  }

  /**
   * The config file plus any prompt file sitting beside it.
   *
   * Only siblings, because `fs.watch` on a directory is not recursive by default and making it so is
   * platform-specific. A prompt in a subdirectory still works -- it is read on every load -- but a change to
   * it is only noticed when the config itself is touched. Beside the config is the obvious place to put one,
   * and it is the case that hot-reloads.
   */
  #promptWatchNames(source: string): ReadonlySet<string> {
    const names = new Set([basename(this.path)])
    const directory = dirname(this.path)
    const candidate = parse(source, [], { allowTrailingComma: true }) as unknown
    const profiles = record(record(candidate)?.modelHarnessProfiles)
    for (const profile of Object.values(profiles ?? {})) {
      const promptPath = record(record(profile)?.systemPrompt)?.path
      if (typeof promptPath !== 'string' || promptPath.length === 0) continue
      const full = resolve(this.#root, promptPath)
      if (dirname(full) === directory) names.add(basename(full))
    }
    return names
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
      // Written owner-only, because this file holds Provider credentials: `options.apiKey` may be the key
      // itself rather than the name of a variable holding it. The launcher creates it `0600` for exactly
      // that reason, and a save that replaced it under the default umask handed every account on the
      // machine a readable copy -- a save is not the moment to widen access to a credential.
      //
      // Set twice on purpose. `writeFile`'s mode is masked by the umask, so it is a ceiling and not a
      // value; `chmod` states the result. Both apply to the temporary file, so the mode is already correct
      // at the instant `rename` publishes it and there is no window where the real path is world-readable.
      await writeFile(temporary, persisted, { encoding: 'utf8', mode: CONFIG_FILE_MODE })
      await chmod(temporary, CONFIG_FILE_MODE)
      await rename(temporary, this.path)
      return this.load()
    })
    this.#reloadTail = operation.then(() => undefined, () => undefined)
    return operation
  }

  start(onChange: (snapshot: ConfigSnapshot) => void): void {
    this.#watcher = watch(dirname(this.path), (_event, filename) => {
      if (filename !== null && !this.#watchedNames.has(filename)) return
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

/**
 * Puts back every secret the client was shown as a placeholder.
 *
 * This is the write half of `redact`, and the two have to cover the same ground. Whatever `redact`
 * replaces, a client reads as `[redacted]` and writes back unchanged when it did not mean to touch it; if
 * this function does not recognise that value, the placeholder is what gets persisted and the real secret
 * is gone. Provider `options.headers` was exactly that gap -- redacted on read, not restored on write, so
 * a round trip through the config Route destroyed a proxy's auth header and replaced it with the literal
 * string `[redacted]`, which then went out on the wire as the credential.
 */
function restoreSecrets(source: string, current: HarnessConfig): string {
  const candidate = parse(source) as unknown
  if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) return source
  let changed = false
  const document = candidate as Record<string, unknown>
  const providers = record(document.providers)
  for (const [providerId, provider] of Object.entries(providers ?? {})) {
    const options = record(record(provider)?.options)
    if (options === null) continue
    const existingOptions = current.providers[providerId]?.options
    if (options.apiKey === '[redacted]') {
      const existing = existingOptions?.apiKey
      if (existing !== undefined) {
        options.apiKey = existing
        changed = true
      }
    }
    if (restoreHeaders(record(options.headers), existingOptions?.headers)) changed = true
  }
  const servers = record(document.mcpServers)
  for (const [serverId, server] of Object.entries(servers ?? {})) {
    if (restoreHeaders(record(record(server)?.headers), current.mcpServers?.[serverId]?.headers)) changed = true
  }
  return changed ? `${JSON.stringify(document, null, 2)}\n` : source
}

/**
 * Restores placeholder header values in place. Returns whether anything was put back.
 *
 * The held value is a `Secret` rather than a string because MCP headers accept the `{ env }` form, and
 * putting back exactly what the file held is the whole point -- a `{ env }` reference reads as `[redacted]`
 * only when it is the resolved string, but the union keeps this honest for either shape.
 */
function restoreHeaders(headers: Record<string, unknown> | null, existing: Readonly<Record<string, string | { readonly env: string; readonly optional?: boolean }>> | undefined): boolean {
  if (headers === null) return false
  let changed = false
  for (const [name, value] of Object.entries(headers)) {
    if (value !== '[redacted]') continue
    const held = existing?.[name]
    if (held !== undefined) {
      headers[name] = held
      changed = true
    }
  }
  return changed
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
  for (const [profileId, profile] of Object.entries(config.modelHarnessProfiles ?? {})) {
    const prompt = profile.systemPrompt
    // Exactly one source. Both is ambiguous about which wins, and neither leaves an Agent with no prompt at
    // all -- which the schema cannot express without a union whose error messages would be unreadable.
    if (prompt.content === undefined && prompt.path === undefined) {
      issue(`/modelHarnessProfiles/${profileId}/systemPrompt`, 'A system prompt needs either content or path.')
    }
    if (prompt.content !== undefined && prompt.path !== undefined) {
      issue(`/modelHarnessProfiles/${profileId}/systemPrompt`, 'A system prompt cannot set both content and path.')
    }
    // Same containment rule as the log path: relative, inside the install root. A prompt is read by the
    // Server and handed straight to a Provider, so an absolute or escaping path would let a config decide
    // to ship the contents of any readable file off the machine.
    if (prompt.path !== undefined && (isAbsolute(prompt.path) || normalize(prompt.path).split(/[\\/]/u).includes('..'))) {
      issue(`/modelHarnessProfiles/${profileId}/systemPrompt/path`, 'System prompt path must stay inside the install root.')
    }
  }
  const verification = config.executive.verification.map((entry) => entry.id)
  if (new Set(verification).size !== verification.length) issue('/executive/verification', 'Verification IDs must be unique.')
  return result
}

/**
 * The config an Agent actually runs on: every `systemPrompt.path` replaced by the text it named.
 *
 * Downstream code reads `systemPrompt.content` and nothing else, so resolving here means `profile.ts`,
 * `context.ts` and the compactor need no knowledge of files at all. The trailing newline a text editor leaves
 * is trimmed, because it would otherwise change the profile digest for a reason no reader would recognise.
 */
function inlinePrompts(config: HarnessConfig, prompts: ReadonlyMap<string, string>): HarnessConfig {
  if (prompts.size === 0) return config
  const profiles = Object.fromEntries(Object.entries(config.modelHarnessProfiles ?? {}).map(([profileId, profile]) => {
    const text = prompts.get(profileId)
    if (text === undefined) return [profileId, profile]
    const { path: _omitted, ...prompt } = profile.systemPrompt
    return [profileId, { ...profile, systemPrompt: { ...prompt, content: text.trimEnd() } }]
  }))
  return { ...config, modelHarnessProfiles: profiles }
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
