import { readdir, readFile } from 'node:fs/promises'
import { watch, type FSWatcher } from 'node:fs'
import { resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { SqliteDatabase } from '../store/database.js'
import type { AccessPort } from '../../../../../packages/contracts/src/index.js'
import type {
  AccessPortReplacementDeclaration,
  LensPlugin,
  LensPluginManifest
} from '../../../../../packages/plugin-sdk/src/index.js'
import { lensError } from '../../../../../packages/contracts/src/index.js'
import { digestJson, now } from '../../shared/codec.js'
import type { CapabilityRegistry } from '../capability/registry.js'

export interface PluginSnapshot {
  readonly plugin_id: string
  readonly version: string
  readonly status: 'loaded' | 'incompatible' | 'failed' | 'pending_restart'
  readonly replaced_ports: readonly string[]
  readonly compatibility_deviations: readonly string[]
  readonly error_code: string | null
}

export interface AccessContractSummary {
  readonly provider: 'core' | 'plugin'
  readonly plugin_id: string | null
  readonly mode: string
  readonly compatibility_deviations: readonly string[]
}

interface DiscoveredPlugin {
  readonly directory: string
  readonly manifest: LensPluginManifest
}

export class PluginRuntime {
  readonly #plugins: DiscoveredPlugin[] = []
  readonly #snapshots: PluginSnapshot[] = []
  readonly #watchers: FSWatcher[] = []
  #watchTimer: NodeJS.Timeout | undefined
  #accessReplacement: {
    readonly pluginId: string
    readonly port: AccessPort
    readonly declaration: AccessPortReplacementDeclaration
  } | undefined

  constructor(private readonly directory: string) {}

  get snapshots(): readonly PluginSnapshot[] {
    return this.#snapshots
  }

  get digest(): string {
    return digestJson(this.#snapshots)
  }

  accessPort(): AccessPort | undefined {
    return this.#accessReplacement?.port
  }

  accessContract(): AccessContractSummary {
    const replacement = this.#accessReplacement
    if (replacement === undefined) {
      return {
        provider: 'core',
        plugin_id: null,
        mode: 'device_allowlist',
        compatibility_deviations: []
      }
    }
    return {
      provider: 'plugin',
      plugin_id: replacement.pluginId,
      mode: replacement.declaration.mode,
      compatibility_deviations: deviationsOf(replacement.declaration)
    }
  }

  async discover(): Promise<void> {
    let entries
    try {
      entries = await readdir(this.directory, { withFileTypes: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw lensError('PLUGIN_LOAD_FAILED', 'The plugin directory cannot be read.', 503, { cause: error })
    }
    for (const entry of entries.filter((item) => item.isDirectory()).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
      const directory = resolve(this.directory, entry.name)
      try {
        const raw: unknown = JSON.parse(await readFile(resolve(directory, 'lens-plugin.json'), 'utf8'))
        const manifest = validateManifest(raw, directory)
        this.#plugins.push({ directory, manifest })
      } catch (error) {
        throw lensError('PLUGIN_LOAD_FAILED', `Plugin ${entry.name} has an invalid manifest.`, 503, { cause: error })
      }
    }
    const ids = new Set<string>()
    for (const plugin of this.#plugins) {
      if (ids.has(plugin.manifest.id)) throw lensError('PLUGIN_LOAD_FAILED', 'Plugin IDs must be unique.', 503)
      ids.add(plugin.manifest.id)
    }
  }

  applyMigrations(database: SqliteDatabase): void {
    for (const plugin of this.#plugins) {
      const migrations = [...(plugin.manifest.migrations ?? [])].sort((a, b) => a.version - b.version)
      for (const migration of migrations) {
        const applied = database.prepare(`
          SELECT 1 FROM schema_migrations WHERE owner_id = ? AND version = ?
        `).get(plugin.manifest.id, migration.version)
        if (applied !== undefined) continue
        database.transaction(() => {
          database.exec(migration.sql)
          database.prepare(`
            INSERT INTO schema_migrations(owner_id, version, name, applied_at) VALUES (?, ?, ?, ?)
          `).run(plugin.manifest.id, migration.version, migration.name, now())
        })()
      }
    }
  }

  async activate(registry: CapabilityRegistry): Promise<void> {
    for (const plugin of this.#plugins) {
      if (!runtimeSupported(plugin.manifest)) {
        this.#snapshots.push({
          plugin_id: plugin.manifest.id,
          version: plugin.manifest.version,
          status: 'incompatible',
          replaced_ports: [],
          compatibility_deviations: [],
          error_code: 'PLUGIN_RUNTIME_UNSUPPORTED'
        })
        continue
      }
      try {
        const module = await import(pathToFileURL(resolve(plugin.directory, plugin.manifest.entry)).href) as {
          readonly default?: LensPlugin
          readonly plugin?: LensPlugin
        }
        const implementation = module.default ?? module.plugin
        if (implementation === undefined || typeof implementation.activate !== 'function') {
          throw new TypeError('Plugin entry must export a LensPlugin.')
        }
        await implementation.activate({
          registry,
          registerCapability: (definition, adapter) => registry.register(definition, adapter),
          replaceAccessPort: (port, declaration) => this.#replaceAccessPort(plugin.manifest.id, port, declaration)
        })
        const replacement = this.#accessReplacement?.pluginId === plugin.manifest.id
          ? this.#accessReplacement
          : undefined
        this.#snapshots.push({
          plugin_id: plugin.manifest.id,
          version: plugin.manifest.version,
          status: replacement !== undefined && !replacement.declaration.compatible ? 'incompatible' : 'loaded',
          replaced_ports: replacement === undefined ? [] : ['access'],
          compatibility_deviations: replacement === undefined ? [] : deviationsOf(replacement.declaration),
          error_code: null
        })
      } catch (cause) {
        this.#snapshots.push({
          plugin_id: plugin.manifest.id,
          version: plugin.manifest.version,
          status: 'failed',
          replaced_ports: [],
          compatibility_deviations: [],
          error_code: 'PLUGIN_LOAD_FAILED'
        })
        throw lensError('PLUGIN_LOAD_FAILED', `Plugin ${plugin.manifest.id} failed to activate.`, 503, { cause })
      }
    }
  }

  startWatching(onChange: () => void, onError: (error: unknown) => void): () => void {
    if (this.#watchers.length > 0) return () => this.stopWatching()
    const directories = [this.directory, ...this.#plugins.map((plugin) => plugin.directory)]
    for (const directory of directories) {
      try {
        this.#watchers.push(watch(directory, { persistent: false }, () => {
          if (this.#watchTimer !== undefined) clearTimeout(this.#watchTimer)
          this.#watchTimer = setTimeout(() => {
            try {
              if (this.#markPendingRestart()) onChange()
            } catch (error) {
              onError(error)
            }
          }, 50)
        }))
      } catch (error) {
        // The plugin directory is optional; a missing directory needs no watcher.
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') onError(error)
      }
    }
    return () => this.stopWatching()
  }

  stopWatching(): void {
    if (this.#watchTimer !== undefined) clearTimeout(this.#watchTimer)
    this.#watchTimer = undefined
    for (const watcher of this.#watchers.splice(0)) watcher.close()
  }

  #markPendingRestart(): boolean {
    let changed = false
    for (let index = 0; index < this.#snapshots.length; index += 1) {
      const snapshot = this.#snapshots[index]
      if (snapshot === undefined || snapshot.status === 'pending_restart') continue
      this.#snapshots[index] = {
        ...snapshot,
        status: 'pending_restart'
      }
      changed = true
    }
    return changed
  }

  #replaceAccessPort(
    pluginId: string,
    port: AccessPort,
    declaration: AccessPortReplacementDeclaration
  ): void {
    if (this.#accessReplacement !== undefined) {
      throw lensError('PLUGIN_LOAD_FAILED', 'Only one plugin may replace the AccessPort.', 503)
    }
    if (!declaration.compatible && (declaration.deviations === undefined || declaration.deviations.length === 0)) {
      throw lensError(
        'PLUGIN_LOAD_FAILED',
        'An incompatible AccessPort replacement must declare deviations.',
        503
      )
    }
    this.#accessReplacement = { pluginId, port, declaration }
  }
}

function deviationsOf(declaration: AccessPortReplacementDeclaration): readonly string[] {
  if (declaration.compatible) return []
  if (declaration.deviations !== undefined && declaration.deviations.length > 0) return [...declaration.deviations]
  return ['The replacement deviates from the core Access contract.']
}

function runtimeSupported(manifest: LensPluginManifest): boolean {
  if (isBunRuntime()) return manifest.engines.bun !== undefined
  // `engines.node` is required by manifest validation, so a Node runtime is always supported.
  return true
}

function isBunRuntime(): boolean {
  const bun = (globalThis as { readonly Bun?: unknown }).Bun
  return typeof bun !== 'undefined'
}

function validateManifest(value: unknown, directory: string): LensPluginManifest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new TypeError('Invalid plugin manifest.')
  const item = value as Readonly<Record<string, unknown>>
  if (typeof item.id !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(item.id)
    || typeof item.version !== 'string' || typeof item.entry !== 'string'
    || typeof item.engines !== 'object' || item.engines === null || Array.isArray(item.engines)) {
    throw new TypeError('Invalid plugin manifest fields.')
  }
  const engines = item.engines as Readonly<Record<string, unknown>>
  if (typeof engines.node !== 'string') throw new TypeError('A Node.js engine declaration is required.')
  const entry = resolve(directory, item.entry)
  const relation = entry.slice(directory.length)
  if (entry !== directory && !relation.startsWith(sep)) throw new TypeError('Plugin entry escapes its directory.')
  const migrations = item.migrations === undefined
    ? undefined
    : (item.migrations as readonly unknown[]).map((migration) => {
        if (typeof migration !== 'object' || migration === null || Array.isArray(migration)) throw new TypeError('Invalid migration.')
        const record = migration as Readonly<Record<string, unknown>>
        if (!Number.isSafeInteger(record.version) || Number(record.version) < 1
          || typeof record.name !== 'string' || typeof record.sql !== 'string') throw new TypeError('Invalid migration.')
        return { version: Number(record.version), name: record.name, sql: record.sql }
      })
  return {
    id: item.id,
    version: item.version,
    engines: {
      node: engines.node,
      ...(typeof engines.bun === 'string' ? { bun: engines.bun } : {})
    },
    entry: item.entry,
    ...(migrations === undefined ? {} : { migrations })
  }
}
