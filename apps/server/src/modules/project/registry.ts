// Top-level control-plane registry of Projects: which ones exist, their
// display name, the initial Workspace paths, and where their per-project
// SQLite database + artifacts directory live. This is deliberately separate
// from (and the source of truth ahead of) the `projects` DB table that
// migrations/009-project-session-hierarchy.sql introduced — that table's
// `root` column is a dead literal `'.'` and every project row there shares
// one physical database/filesystem. This registry is what actually backs
// physical multi-project isolation; see docs/design/multi-project-support-plan.md.
//
// File format and concurrency model mirror PairStore (mutex + atomic
// temp-file-then-rename writes + fs.watch), since this is the same kind of
// small, infrequently-written control file.

import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { watch, type FSWatcher } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { lensError } from '../../../../../packages/contracts/src/index.js'
import { now, utf8Length } from '../../shared/codec.js'
import { Mutex } from '../../shared/mutex.js'

export interface ProjectRegistryRecord {
  readonly project_id: string
  readonly name: string
  /** Bootstrap-only paths imported into the Project's default Workspace. */
  readonly initial_workspace_paths: readonly string[]
  readonly db_path: string
  readonly artifacts_dir: string
  readonly archived_at: string | null
  readonly created_at: string
  readonly updated_at: string
}

interface RegistryDocument {
  readonly projects: readonly ProjectRegistryRecord[]
}

const MAX_REGISTRY_BYTES = 1024 * 1024
const MAX_PROJECTS = 4096

export class ProjectRegistry {
  readonly #path: string
  readonly #mutex = new Mutex()
  #records = new Map<string, ProjectRegistryRecord>()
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
      await writeFile(this.#path, '{\n  "projects": []\n}\n', 'utf8')
      await this.#reload()
    }
  }

  async #reload(): Promise<void> {
    await this.#mutex.runExclusive(async () => {
      const file = await stat(this.#path)
      if (file.size > MAX_REGISTRY_BYTES) {
        throw lensError('PROJECT_REGISTRY_INVALID', 'The project registry exceeds 1 MiB.', 503)
      }
      const content = await readFile(this.#path, 'utf8')
      this.#replace(parseRegistryDocument(content))
    })
  }

  list(includeArchived: boolean): readonly ProjectRegistryRecord[] {
    const all = [...this.#records.values()].sort((left, right) => left.created_at < right.created_at ? -1 : 1)
    return includeArchived ? all : all.filter((record) => record.archived_at === null)
  }

  get(projectId: string): ProjectRegistryRecord {
    const record = this.#records.get(projectId)
    if (record === undefined) {
      throw lensError('PROJECT_NOT_FOUND', 'The requested Project does not exist.', 404)
    }
    return record
  }

  tryGet(projectId: string): ProjectRegistryRecord | undefined {
    return this.#records.get(projectId)
  }

  async create(name: string, initialWorkspacePaths: readonly string[], storageRoot: string): Promise<ProjectRegistryRecord> {
    if (utf8Length(name) === 0 || utf8Length(name) > 256) {
      throw lensError('PROJECT_NAME_INVALID', 'The project name must be 1-256 bytes.', 422)
    }
    return this.#mutex.runExclusive(async () => {
      const latestContent = await readFile(this.#path, 'utf8')
      const latest = parseRegistryDocument(latestContent)
      if (latest.projects.some((record) => record.archived_at === null
        && initialWorkspacePaths.some((path) => record.initial_workspace_paths.includes(path)))) {
        throw lensError('PROJECT_ROOT_ALREADY_REGISTERED', 'A Project already exists for this Workspace path.', 409)
      }
      if (latest.projects.length >= MAX_PROJECTS) {
        throw lensError('PROJECT_REGISTRY_CAPACITY', 'The project registry is at capacity.', 503)
      }
      const projectId = `project:${randomUUID()}`
      const timestamp = now()
      const record: ProjectRegistryRecord = {
        project_id: projectId,
        name,
        initial_workspace_paths: [...initialWorkspacePaths],
        db_path: resolve(storageRoot, projectId, 'lens.db'),
        artifacts_dir: resolve(storageRoot, projectId, 'artifacts'),
        archived_at: null,
        created_at: timestamp,
        updated_at: timestamp
      }
      await this.#persist({ projects: [...latest.projects, record] })
      return record
    })
  }

  // Called once at boot: if the registry is empty (first run under the
  // multi-project model), "claims" the pre-existing single-project
  // database/artifacts locations as project:default rather than moving or
  // recreating them — preserves all existing history with zero data loss.
  async seedDefaultIfEmpty(input: {
    readonly initialWorkspacePaths: readonly string[]
    readonly dbPath: string
    readonly artifactsDir: string
  }): Promise<void> {
    await this.#mutex.runExclusive(async () => {
      const latestContent = await readFile(this.#path, 'utf8')
      const latest = parseRegistryDocument(latestContent)
      if (latest.projects.length > 0) return
      const timestamp = now()
      const record: ProjectRegistryRecord = {
        project_id: 'project:default',
        name: 'Project',
        initial_workspace_paths: [...input.initialWorkspacePaths],
        db_path: input.dbPath,
        artifacts_dir: input.artifactsDir,
        archived_at: null,
        created_at: timestamp,
        updated_at: timestamp
      }
      await this.#persist({ projects: [record] })
    })
  }

  async rename(projectId: string, name: string): Promise<ProjectRegistryRecord> {
    return this.#mutate(projectId, (record) => ({ ...record, name, updated_at: now() }))
  }

  async setArchived(projectId: string, archived: boolean): Promise<ProjectRegistryRecord> {
    return this.#mutate(projectId, (record) => ({
      ...record,
      archived_at: archived ? now() : null,
      updated_at: now()
    }))
  }

  async #mutate(
    projectId: string,
    updater: (record: ProjectRegistryRecord) => ProjectRegistryRecord
  ): Promise<ProjectRegistryRecord> {
    return this.#mutex.runExclusive(async () => {
      const latestContent = await readFile(this.#path, 'utf8')
      const latest = parseRegistryDocument(latestContent)
      const index = latest.projects.findIndex((record) => record.project_id === projectId)
      if (index === -1) {
        throw lensError('PROJECT_NOT_FOUND', 'The requested Project does not exist.', 404)
      }
      const existing = latest.projects[index]
      if (existing === undefined) throw lensError('PROJECT_NOT_FOUND', 'The requested Project does not exist.', 404)
      const updated = updater(existing)
      const projects = latest.projects.map((record, position) => position === index ? updated : record)
      await this.#persist({ projects })
      return updated
    })
  }

  async #persist(document: RegistryDocument): Promise<void> {
    const content = `${JSON.stringify(document, null, 2)}\n`
    if (Buffer.byteLength(content) > MAX_REGISTRY_BYTES) {
      throw lensError('PROJECT_REGISTRY_CAPACITY', 'The project registry is at capacity.', 503)
    }
    const temporary = `${this.#path}.${process.pid}.tmp`
    await writeFile(temporary, content, 'utf8')
    await rename(temporary, this.#path)
    this.#replace(document)
  }

  #replace(document: RegistryDocument): void {
    this.#records = new Map(document.projects.map((record) => [record.project_id, record]))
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
    throw lensError('PROJECT_REGISTRY_INVALID', 'The project registry is invalid JSON.', 503, { cause })
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw lensError('PROJECT_REGISTRY_INVALID', 'The project registry is invalid.', 503)
  }
  const root = value as Record<string, unknown>
  if (Object.keys(root).length !== 1 || !Array.isArray(root.projects)) {
    throw lensError('PROJECT_REGISTRY_INVALID', 'The project registry is invalid.', 503)
  }
  const ids = new Set<string>()
  const projects = root.projects.map((raw): ProjectRegistryRecord => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw lensError('PROJECT_REGISTRY_INVALID', 'A project record is invalid.', 503)
    }
    const record = raw as Record<string, unknown>
    const id = requireString(record.project_id)
    if (ids.has(id)) throw lensError('PROJECT_REGISTRY_INVALID', 'Duplicate project_id.', 503)
    ids.add(id)
    return {
      project_id: id,
      name: requireString(record.name),
      initial_workspace_paths: Array.isArray(record.initial_workspace_paths)
        ? requireStringArray(record.initial_workspace_paths)
        : [typeof record.initial_workspace_path === 'string'
            ? requireString(record.initial_workspace_path)
            : requireString(record.root)],
      db_path: requireString(record.db_path),
      artifacts_dir: requireString(record.artifacts_dir),
      archived_at: record.archived_at === null ? null : requireString(record.archived_at),
      created_at: requireString(record.created_at),
      updated_at: requireString(record.updated_at)
    }
  })
  return { projects }
}

function requireString(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw lensError('PROJECT_REGISTRY_INVALID', 'A project record field is invalid.', 503)
  }
  return value
}

function requireStringArray(value: unknown): readonly string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw lensError('PROJECT_REGISTRY_INVALID', 'A Project Workspace path list is invalid.', 503)
  }
  const paths = value.map(requireString)
  if (new Set(paths).size !== paths.length) {
    throw lensError('PROJECT_REGISTRY_INVALID', 'A Project Workspace path list contains duplicates.', 503)
  }
  return paths
}
