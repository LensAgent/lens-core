// Top-level control-plane registry of Workspaces: which ones exist, their
// display name, their real filesystem root, and where their per-workspace
// SQLite database + artifacts directory live. This is deliberately separate
// from (and the source of truth ahead of) the `workspaces` DB table that
// migrations/009-workspace-session-hierarchy.sql introduced — that table's
// `root` column is a dead literal `'.'` and every workspace row there shares
// one physical database/filesystem. This registry is what actually backs
// physical multi-workspace isolation; see docs/design/multi-workspace-support-plan.md.
//
// File format and concurrency model mirror PairStore (mutex + atomic
// temp-file-then-rename writes + fs.watch), since this is the same kind of
// small, infrequently-written control file.

import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { watch, type FSWatcher } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { lensError } from '../../../../../packages/contracts/src/index.js'
import { digestBytes, now, utf8Length } from '../../shared/codec.js'
import { Mutex } from '../../shared/mutex.js'

export interface WorkspaceRegistryRecord {
  readonly workspace_id: string
  readonly name: string
  readonly root: string
  readonly db_path: string
  readonly artifacts_dir: string
  readonly archived_at: string | null
  readonly created_at: string
  readonly updated_at: string
}

interface RegistryDocument {
  readonly workspaces: readonly WorkspaceRegistryRecord[]
}

const MAX_REGISTRY_BYTES = 1024 * 1024
const MAX_WORKSPACES = 4096

export class WorkspaceRegistry {
  readonly #path: string
  readonly #mutex = new Mutex()
  #records = new Map<string, WorkspaceRegistryRecord>()
  #fileDigest = digestBytes('')
  #watcher: FSWatcher | undefined
  #watchTimer: NodeJS.Timeout | undefined

  constructor(path: string) {
    this.#path = resolve(path)
  }

  async loadInitial(): Promise<void> {
    try {
      await this.#reload()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      await mkdir(dirname(this.#path), { recursive: true })
      await writeFile(this.#path, '{\n  "workspaces": []\n}\n', 'utf8')
      await this.#reload()
    }
  }

  async #reload(): Promise<void> {
    await this.#mutex.runExclusive(async () => {
      const file = await stat(this.#path)
      if (file.size > MAX_REGISTRY_BYTES) {
        throw lensError('WORKSPACE_REGISTRY_INVALID', 'The workspace registry exceeds 1 MiB.', 503)
      }
      const content = await readFile(this.#path, 'utf8')
      this.#replace(parseRegistryDocument(content), content)
    })
  }

  list(includeArchived: boolean): readonly WorkspaceRegistryRecord[] {
    const all = [...this.#records.values()].sort((left, right) => left.created_at < right.created_at ? -1 : 1)
    return includeArchived ? all : all.filter((record) => record.archived_at === null)
  }

  get(workspaceId: string): WorkspaceRegistryRecord {
    const record = this.#records.get(workspaceId)
    if (record === undefined) {
      throw lensError('WORKSPACE_NOT_FOUND', 'The requested Workspace does not exist.', 404)
    }
    return record
  }

  tryGet(workspaceId: string): WorkspaceRegistryRecord | undefined {
    return this.#records.get(workspaceId)
  }

  async create(name: string, root: string, storageRoot: string): Promise<WorkspaceRegistryRecord> {
    if (utf8Length(name) === 0 || utf8Length(name) > 256) {
      throw lensError('WORKSPACE_NAME_INVALID', 'The workspace name must be 1-256 bytes.', 422)
    }
    return this.#mutex.runExclusive(async () => {
      const latestContent = await readFile(this.#path, 'utf8')
      const latest = parseRegistryDocument(latestContent)
      if (latest.workspaces.some((record) => record.root === root && record.archived_at === null)) {
        throw lensError('WORKSPACE_ROOT_ALREADY_REGISTERED', 'A Workspace already exists for this path.', 409)
      }
      if (latest.workspaces.length >= MAX_WORKSPACES) {
        throw lensError('WORKSPACE_REGISTRY_CAPACITY', 'The workspace registry is at capacity.', 503)
      }
      const workspaceId = `workspace:${randomUUID()}`
      const timestamp = now()
      const record: WorkspaceRegistryRecord = {
        workspace_id: workspaceId,
        name,
        root,
        db_path: resolve(storageRoot, workspaceId, 'lens.db'),
        artifacts_dir: resolve(storageRoot, workspaceId, 'artifacts'),
        archived_at: null,
        created_at: timestamp,
        updated_at: timestamp
      }
      await this.#persist({ workspaces: [...latest.workspaces, record] })
      return record
    })
  }

  // Called once at boot: if the registry is empty (first run under the
  // multi-workspace model), "claims" the pre-existing single-workspace
  // database/artifacts locations as workspace:default rather than moving or
  // recreating them — preserves all existing history with zero data loss.
  async seedDefaultIfEmpty(input: {
    readonly root: string
    readonly dbPath: string
    readonly artifactsDir: string
  }): Promise<void> {
    await this.#mutex.runExclusive(async () => {
      const latestContent = await readFile(this.#path, 'utf8')
      const latest = parseRegistryDocument(latestContent)
      if (latest.workspaces.length > 0) return
      const timestamp = now()
      const record: WorkspaceRegistryRecord = {
        workspace_id: 'workspace:default',
        name: 'Workspace',
        root: input.root,
        db_path: input.dbPath,
        artifacts_dir: input.artifactsDir,
        archived_at: null,
        created_at: timestamp,
        updated_at: timestamp
      }
      await this.#persist({ workspaces: [record] })
    })
  }

  async rename(workspaceId: string, name: string): Promise<WorkspaceRegistryRecord> {
    return this.#mutate(workspaceId, (record) => ({ ...record, name, updated_at: now() }))
  }

  async setArchived(workspaceId: string, archived: boolean): Promise<WorkspaceRegistryRecord> {
    return this.#mutate(workspaceId, (record) => ({
      ...record,
      archived_at: archived ? now() : null,
      updated_at: now()
    }))
  }

  async #mutate(
    workspaceId: string,
    updater: (record: WorkspaceRegistryRecord) => WorkspaceRegistryRecord
  ): Promise<WorkspaceRegistryRecord> {
    return this.#mutex.runExclusive(async () => {
      const latestContent = await readFile(this.#path, 'utf8')
      const latest = parseRegistryDocument(latestContent)
      const index = latest.workspaces.findIndex((record) => record.workspace_id === workspaceId)
      if (index === -1) {
        throw lensError('WORKSPACE_NOT_FOUND', 'The requested Workspace does not exist.', 404)
      }
      const existing = latest.workspaces[index]
      if (existing === undefined) throw lensError('WORKSPACE_NOT_FOUND', 'The requested Workspace does not exist.', 404)
      const updated = updater(existing)
      const workspaces = latest.workspaces.map((record, position) => position === index ? updated : record)
      await this.#persist({ workspaces })
      return updated
    })
  }

  async #persist(document: RegistryDocument): Promise<void> {
    const content = `${JSON.stringify(document, null, 2)}\n`
    if (Buffer.byteLength(content) > MAX_REGISTRY_BYTES) {
      throw lensError('WORKSPACE_REGISTRY_CAPACITY', 'The workspace registry is at capacity.', 503)
    }
    const temporary = `${this.#path}.${process.pid}.tmp`
    await writeFile(temporary, content, 'utf8')
    await rename(temporary, this.#path)
    this.#replace(document, content)
  }

  #replace(document: RegistryDocument, content: string): void {
    this.#records = new Map(document.workspaces.map((record) => [record.workspace_id, record]))
    this.#fileDigest = digestBytes(content)
  }

  startWatching(onError: (error: unknown) => void): () => void {
    if (this.#watcher !== undefined) return () => this.stopWatching()
    this.#watcher = watch(this.#path, { persistent: false }, () => {
      if (this.#watchTimer !== undefined) clearTimeout(this.#watchTimer)
      this.#watchTimer = setTimeout(() => { void this.#reload().catch(onError) }, 50)
    })
    return () => this.stopWatching()
  }

  stopWatching(): void {
    if (this.#watchTimer !== undefined) clearTimeout(this.#watchTimer)
    this.#watchTimer = undefined
    this.#watcher?.close()
    this.#watcher = undefined
  }
}

function parseRegistryDocument(content: string): RegistryDocument {
  let value: unknown
  try {
    value = JSON.parse(content)
  } catch (cause) {
    throw lensError('WORKSPACE_REGISTRY_INVALID', 'The workspace registry is invalid JSON.', 503, { cause })
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw lensError('WORKSPACE_REGISTRY_INVALID', 'The workspace registry is invalid.', 503)
  }
  const root = value as Record<string, unknown>
  if (Object.keys(root).length !== 1 || !Array.isArray(root.workspaces)) {
    throw lensError('WORKSPACE_REGISTRY_INVALID', 'The workspace registry is invalid.', 503)
  }
  const ids = new Set<string>()
  const workspaces = root.workspaces.map((raw): WorkspaceRegistryRecord => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw lensError('WORKSPACE_REGISTRY_INVALID', 'A workspace record is invalid.', 503)
    }
    const record = raw as Record<string, unknown>
    const id = requireString(record.workspace_id)
    if (ids.has(id)) throw lensError('WORKSPACE_REGISTRY_INVALID', 'Duplicate workspace_id.', 503)
    ids.add(id)
    return {
      workspace_id: id,
      name: requireString(record.name),
      root: requireString(record.root),
      db_path: requireString(record.db_path),
      artifacts_dir: requireString(record.artifacts_dir),
      archived_at: record.archived_at === null ? null : requireString(record.archived_at),
      created_at: requireString(record.created_at),
      updated_at: requireString(record.updated_at)
    }
  })
  return { workspaces }
}

function requireString(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw lensError('WORKSPACE_REGISTRY_INVALID', 'A workspace record field is invalid.', 503)
  }
  return value
}
