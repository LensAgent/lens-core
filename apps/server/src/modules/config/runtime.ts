import { readFile, rename, stat, writeFile } from 'node:fs/promises'
import { watch, type FSWatcher } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { parse, printParseErrorCode, type ParseError } from 'jsonc-parser'
import { Value } from '@sinclair/typebox/value'
import { lensError } from '../../../../../packages/contracts/src/index.js'
import { containsAsciiControl, digestBytes, digestJson } from '../../shared/codec.js'
import { HarnessConfigSchema, type HarnessConfig } from './schema.js'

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

const MAX_CONFIG_BYTES = 2 * 1024 * 1024
const RESTART_FIELDS = ['listen', 'tls', 'database', 'artifacts', 'plugins'] as const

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
  #watcher: FSWatcher | undefined
  #watchTimer: NodeJS.Timeout | undefined

  constructor(path: string) {
    this.#path = resolve(path)
  }

  async loadInitial(): Promise<void> {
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
      content: this.#fileSize > MAX_CONFIG_BYTES ? null : this.#content,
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
      ? validateSemantics(value)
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
    const result = this.validate(content)
    if (!result.valid || result.config === null) {
      throw lensError('CONFIG_INVALID', 'The Lens configuration is invalid.', 422, {
        details: { issue_count: result.errors.length }
      })
    }
    const temporary = `${this.#path}.${process.pid}.tmp`
    await writeFile(temporary, content, 'utf8')
    await rename(temporary, this.#path)
    this.#applyCandidate(content, result.config)
    return this.document
  }

  async reloadFromDisk(): Promise<boolean> {
    const file = await stat(this.#path)
    if (file.size > MAX_CONFIG_BYTES) {
      const content = await readFile(this.#path)
      this.#content = ''
      this.#fileSize = content.byteLength
      this.#fileDigest = digestBytes(content)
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

function validateSemantics(config: HarnessConfig): readonly SchemaIssue[] {
  const issues: SchemaIssue[] = []
  for (const providerId of Object.keys(config.providers)) {
    if (!/^[a-z0-9][a-z0-9._-]{0,127}$/.test(providerId)) {
      issues.push({ path: `/providers/${providerId}`, code: 'provider_id', message: 'Invalid provider ID.' })
    }
  }
  const refs = [
    config.modelRoles.default,
    config.modelRoles.compactor ?? config.modelRoles.default,
    config.modelRoles['auto-review'] ?? config.modelRoles.default,
    ...config.providerRouting.fallback
  ]
  for (const ref of refs) {
    const slash = ref.indexOf('/')
    const provider = slash > 0 ? ref.slice(0, slash) : ''
    const model = slash > 0 ? ref.slice(slash + 1) : ''
    if (ref.length > 512 || !/^[a-z0-9][a-z0-9._-]{0,127}$/.test(provider)
      || !model || containsAsciiControl(model, true)) {
      issues.push({ path: '/modelRoles', code: 'model_ref', message: `Invalid model reference: ${ref}` })
    } else if (config.providers[provider]?.models[model] === undefined) {
      issues.push({ path: '/modelRoles', code: 'model_not_found', message: `Unknown model reference: ${ref}` })
    }
  }
  if (config.tls.enabled && (config.tls.certFile === null || config.tls.keyFile === null)) {
    issues.push({ path: '/tls', code: 'tls_files', message: 'TLS requires certFile and keyFile.' })
  }
  if (config.historyRetention.purgeMode === 'after_days' && config.historyRetention.purgeArchivedAfterDays === null) {
    issues.push({ path: '/historyRetention', code: 'purge_days', message: 'after_days requires a positive day count.' })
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
  return issues
}

export function resolveConfigPath(workspaceRoot: string, configPath: string): string {
  return resolve(dirname(resolve(workspaceRoot, configPath)), configPath.split(/[\\/]/).at(-1) ?? configPath)
}
