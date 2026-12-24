import { digest, id, now } from '../../core/codec.js'
import { fail, type Json, type Page } from '../../core/domain.js'
import { encodeJson } from '../compression.js'
import { runtimeSnapshotRows } from '../projections/runtime-snapshot.js'
import { doc, owned, refs, stringField, uniqueName } from '../row-codec.js'
import type { StoreKernel } from '../store-kernel.js'
import type { CleanupIdentity, Document, PageOptions, Row } from '../types.js'

export class ProjectRepo {
  constructor(readonly k: StoreKernel) {}

  listProjects(options: PageOptions, archive: 'active' | 'archived' | 'all' = 'active', allowedProjectIds?: readonly string[]): Page<Document> {
    const clauses = [archive === 'all' ? '1 = 1' : archive === 'archived' ? 'archived_at IS NOT NULL' : 'archived_at IS NULL']
    const params: unknown[] = []
    if (allowedProjectIds !== undefined && !allowedProjectIds.includes('*')) {
      if (allowedProjectIds.length === 0) {
        return this.k.page('SELECT * FROM projects WHERE 1 = 0', [], options)
      }
      clauses.push('id IN (SELECT value FROM json_each(?))')
      params.push(JSON.stringify(allowedProjectIds))
    }
    return this.k.page(`SELECT * FROM projects WHERE ${clauses.join(' AND ')}`, params, options)
  }

  defaultProject(): Document | null {
    const row = this.k.prepare('SELECT * FROM projects WHERE archived_at IS NULL ORDER BY created_at, id LIMIT 1').get() as Row | undefined
    return row === undefined ? null : doc(row)
  }

  getProviderModelCatalog(providerId: string): Document | null {
    const row = this.k.prepare('SELECT * FROM provider_model_catalogs WHERE provider_id = ?').get(providerId) as Row | undefined
    return row === undefined ? null : doc(row)
  }

  saveProviderModelCatalog(projectId: string, providerId: string, adapter: string, configDigest: string,
    modelIds: readonly string[], expectedRevision: number | null): Document {
    return this.k.write(projectId, [], () => {
      const current = this.getProviderModelCatalog(providerId)
      if ((current === null ? null : current.revision) !== expectedRevision) {
        fail('MODEL_CATALOG_REFRESH_CONFLICT', 409, 'The Provider model catalog changed during refresh.')
      }
      const revision = expectedRevision === null ? 0 : expectedRevision + 1
      this.k.prepare(`INSERT INTO provider_model_catalogs(provider_id, config_digest, adapter, content_digest, model_ids_json, revision, fetched_at)
        VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(provider_id) DO UPDATE SET config_digest = excluded.config_digest,
          adapter = excluded.adapter, content_digest = excluded.content_digest, model_ids_json = excluded.model_ids_json,
          revision = excluded.revision, fetched_at = excluded.fetched_at`)
        .run(providerId, configDigest, adapter, digest({ provider_id: providerId, model_ids: modelIds }), JSON.stringify(modelIds), revision, now())
      return this.getProviderModelCatalog(providerId) as Document
    })
  }

  getCommunityModelCatalog(providerId: string): Document | null {
    const row = this.k.prepare('SELECT * FROM community_model_catalogs WHERE provider_id = ?').get(providerId) as Row | undefined
    return row === undefined ? null : doc(row)
  }

  saveCommunityModelCatalog(projectId: string, providerId: string, sourceProviderId: string, configDigest: string,
    models: readonly { readonly model_id: string; readonly context_window_tokens: number; readonly source_updated_at: string | null }[],
    expectedRevision: number | null): Document {
    return this.k.write(projectId, [], () => {
      const current = this.getCommunityModelCatalog(providerId)
      if ((current === null ? null : current.revision) !== expectedRevision) {
        fail('MODEL_CATALOG_REFRESH_CONFLICT', 409, 'The community model catalog changed during refresh.')
      }
      const revision = expectedRevision === null ? 0 : expectedRevision + 1
      this.k.prepare(`INSERT INTO community_model_catalogs(provider_id, source_provider_id, config_digest, content_digest, models_json, revision, fetched_at)
        VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(provider_id) DO UPDATE SET source_provider_id = excluded.source_provider_id,
          config_digest = excluded.config_digest, content_digest = excluded.content_digest, models_json = excluded.models_json,
          revision = excluded.revision, fetched_at = excluded.fetched_at`)
        .run(providerId, sourceProviderId, configDigest, digest({ provider_id: sourceProviderId, models }), JSON.stringify(models), revision, now())
      return this.getCommunityModelCatalog(providerId) as Document
    })
  }

  createProject(name: string, paths: readonly string[], executorId = 'remote'): Document {
    const projectId = id('project')
    const workspaceId = id('workspace')
    const timestamp = now()
    return this.k.write(projectId, refs(['project', projectId], ['workspace', workspaceId]), () => {
      this.k.prepare('INSERT INTO projects(id, name, archived_at, revision, created_at, updated_at) VALUES (?, ?, NULL, 0, ?, ?)')
        .run(projectId, name, timestamp, timestamp)
      this.k.prepare(`INSERT INTO workspaces(id, project_id, name, is_default, executor_ref, revision, created_at, updated_at) VALUES (?, ?, 'Default', 1, ?, 0, ?, ?)`)
        .run(workspaceId, projectId, executorId, timestamp, timestamp)
      this.k.replaceWorkspacePaths(workspaceId, paths)
      return this.k.getProject(projectId)
    })
  }

  updateProject(projectId: string, expectedRevision: number, name: string, maxSubagentDepth?: number): Document {
    if (maxSubagentDepth !== undefined && (!Number.isSafeInteger(maxSubagentDepth) || maxSubagentDepth < 0)) {
      fail('INVALID_INPUT', 400, 'max_subagent_depth must be a non-negative integer.')
    }
    return this.k.write(projectId, refs(['project', projectId]), () => {
      this.k.expect(this.k.require('projects', projectId), expectedRevision)
      this.k.prepare('UPDATE projects SET name = ?, max_subagent_depth = COALESCE(?, max_subagent_depth), revision = revision + 1, updated_at = ? WHERE id = ?')
        .run(name, maxSubagentDepth ?? null, now(), projectId)
      return this.k.getProject(projectId)
    })
  }

  disabledSkills(projectId: string): readonly string[] {
    this.k.requireProject(projectId)
    return this.k.all('SELECT capability_id FROM project_disabled_skills WHERE project_id = ? ORDER BY capability_id', projectId)
      .map(row => String(row.capability_id))
  }

  replaceDisabledSkills(projectId: string, expectedRevision: number, capabilityIds: readonly string[]): Document {
    if (new Set(capabilityIds).size !== capabilityIds.length || capabilityIds.some(entry => !/^skill:[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(entry))) {
      fail('INVALID_INPUT', 400, 'disabled_skill_ids must contain distinct Skill capability IDs.')
    }
    this.k.requireProject(projectId)
    const agents = this.k.all('SELECT a.id FROM agents a JOIN tasks t ON t.id = a.task_id WHERE t.project_id = ?', projectId)
      .map(row => String(row.id))
    return this.k.write(projectId, refs(['project', projectId], ...agents.map(agentId => ['agent', agentId] as const)), () => {
      this.k.expect(this.k.require('projects', projectId), expectedRevision)
      this.k.prepare('DELETE FROM project_disabled_skills WHERE project_id = ?').run(projectId)
      const insert = this.k.prepare('INSERT INTO project_disabled_skills(project_id, capability_id) VALUES (?, ?)')
      const unassign = this.k.prepare('DELETE FROM capability_assignments WHERE agent_id = ? AND capability_id = ?')
      for (const capabilityId of capabilityIds) insert.run(projectId, capabilityId)
      for (const agentId of agents) {
        this.k.deactivateSkillInstructions(agentId, capabilityIds)
        for (const capabilityId of capabilityIds) unassign.run(agentId, capabilityId)
      }
      this.k.prepare('UPDATE projects SET revision = revision + 1, updated_at = ? WHERE id = ?').run(now(), projectId)
      return { project_revision: Number(this.k.require('projects', projectId).revision), disabled_skill_ids: this.disabledSkills(projectId) }
    })
  }

  archiveProject(projectId: string, expectedRevision: number, archived: boolean): Document {
    return this.k.write(projectId, refs(['project', projectId]), () => {
      this.k.expect(this.k.require('projects', projectId), expectedRevision)
      if (archived && this.k.count(`SELECT COUNT(*) AS count FROM calls WHERE project_id = ? AND state IN ('WAITING', 'QUEUED', 'RUNNING')`, projectId) > 0) {
        fail('PROJECT_BUSY', 409, 'The Project has active Calls.')
      }
      this.k.prepare('UPDATE projects SET archived_at = ?, revision = revision + 1, updated_at = ? WHERE id = ?')
        .run(archived ? now() : null, now(), projectId)
      return this.k.getProject(projectId)
    })
  }

  createWorkspace(projectId: string, name: string, paths: readonly string[], makeDefault: boolean, executorId = 'remote'): Document {
    const workspaceId = id('workspace')
    const timestamp = now()
    return this.k.write(projectId, refs(['workspace', workspaceId]), () => {
      this.k.activeProject(projectId)
      if (makeDefault) this.k.prepare('UPDATE workspaces SET is_default = 0 WHERE project_id = ?').run(projectId)
      uniqueName(name, () => {
        this.k.prepare('INSERT INTO workspaces(id, project_id, name, is_default, executor_ref, revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)')
          .run(workspaceId, projectId, name, makeDefault ? 1 : 0, executorId, timestamp, timestamp)
      })
      this.k.replaceWorkspacePaths(workspaceId, paths)
      return this.k.getWorkspace(projectId, workspaceId)
    })
  }

  updateWorkspace(projectId: string, workspaceId: string, expectedRevision: number, name: string, paths: readonly string[], makeDefault: boolean): Document {
    return this.k.write(projectId, refs(['workspace', workspaceId]), () => {
      const current = this.k.require('workspaces', workspaceId)
      owned(current, 'project_id', projectId)
      this.k.expect(current, expectedRevision)
      if (!makeDefault && Number(current.is_default) === 1) fail('DEFAULT_WORKSPACE_REQUIRED', 409, 'Select another default Workspace first.')
      if (makeDefault) this.k.prepare('UPDATE workspaces SET is_default = 0 WHERE project_id = ?').run(projectId)
      uniqueName(name, () => {
        this.k.prepare('UPDATE workspaces SET name = ?, is_default = ?, revision = revision + 1, updated_at = ? WHERE id = ?')
          .run(name, makeDefault ? 1 : 0, now(), workspaceId)
      })
      this.k.replaceWorkspacePaths(workspaceId, paths)
      return this.k.getWorkspace(projectId, workspaceId)
    })
  }

  deleteWorkspace(projectId: string, workspaceId: string, expectedRevision: number): void {
    this.k.write(projectId, refs(['workspace', workspaceId]), () => {
      const current = this.k.require('workspaces', workspaceId)
      owned(current, 'project_id', projectId)
      this.k.expect(current, expectedRevision)
      if (Number(current.is_default) === 1) fail('DEFAULT_WORKSPACE_REQUIRED', 409, 'The default Workspace cannot be deleted.')
      const calls = this.k.count('SELECT COUNT(*) AS count FROM calls WHERE workspace_id = ?', workspaceId)
      if (calls > 0) fail('WORKSPACE_NOT_DELETABLE', 409, `The Workspace is referenced by ${calls} Call${calls === 1 ? '' : 's'} in history.`)
      this.k.prepare('DELETE FROM workspaces WHERE id = ?').run(workspaceId)
    })
  }

  workspaceOwner(workspaceId: string): { readonly projectId: string } {
    return { projectId: String(this.k.require('workspaces', workspaceId).project_id) }
  }

  listTasks(projectId: string, options: PageOptions, archived = false): Page<Document> {
    this.k.requireProject(projectId)
    const page = this.k.page('SELECT * FROM tasks WHERE project_id = ? AND (? = 1 OR archived_at IS NULL)', [projectId, archived ? 1 : 0], options)
    const workspaces = this.k.taskWorkspaceIds(page.items.map((task) => stringField(task.id)))
    return {
      ...page,
      items: page.items.map((task) => ({
        ...task,
        workspace_ids: workspaces.get(stringField(task.id)) ?? [],
        // Documented as nullable; retention has no per-Task column, so it is always absent today.
        purge_after: task.purge_after ?? null
      }))
    }
  }

  projectDetail(projectId: string): Document {
    const project = this.k.getProject(projectId)
    return {
      project,
      task_count: this.k.count('SELECT COUNT(*) AS count FROM tasks WHERE project_id = ?', projectId),
      active_task_count: this.k.count('SELECT COUNT(*) AS count FROM tasks WHERE project_id = ? AND archived_at IS NULL', projectId),
      session_count: this.k.count('SELECT COUNT(*) AS count FROM sessions s JOIN tasks t ON t.id = s.task_id WHERE t.project_id = ?', projectId)
    }
  }

  taskDetail(projectId: string, taskId: string): Document {
    const task = this.k.getTask(projectId, taskId)
    return {
      task,
      root_agent_count: this.k.count('SELECT COUNT(*) AS count FROM agents WHERE task_id = ? AND parent_agent_id IS NULL', taskId),
      total_agent_count: this.k.count('SELECT COUNT(*) AS count FROM agents WHERE task_id = ?', taskId),
      active_run_count: this.k.count(
        `SELECT COUNT(*) AS count FROM runs r JOIN agents a ON a.id = r.agent_id
         WHERE a.task_id = ? AND r.state <> 'TERMINAL'`,
        taskId
      )
    }
  }

  createTask(projectId: string, title: string): Document {
    const taskId = id('task')
    const timestamp = now()
    return this.k.write(projectId, refs(['task', taskId]), () => {
      this.k.activeProject(projectId)
      this.k.prepare('INSERT INTO tasks(id, project_id, title, archived_at, revision, created_at, updated_at) VALUES (?, ?, ?, NULL, 0, ?, ?)')
        .run(taskId, projectId, title, timestamp, timestamp)
      return this.k.getTask(projectId, taskId)
    })
  }

  updateTask(projectId: string, taskId: string, expectedRevision: number, title: string): Document {
    return this.k.write(projectId, refs(['task', taskId]), () => {
      const current = this.k.require('tasks', taskId)
      owned(current, 'project_id', projectId)
      this.k.expect(current, expectedRevision)
      this.k.prepare('UPDATE tasks SET title = ?, revision = revision + 1, updated_at = ? WHERE id = ?')
        .run(title, now(), taskId)
      return this.k.getTask(projectId, taskId)
    })
  }

  archiveTask(projectId: string, taskId: string, expectedRevision: number, archived: boolean): Document {
    return this.k.write(projectId, refs(['task', taskId]), () => {
      const current = this.k.require('tasks', taskId)
      owned(current, 'project_id', projectId)
      this.k.expect(current, expectedRevision)
      if (archived && this.k.count(`SELECT COUNT(*) AS count FROM runs r JOIN agents a ON a.id = r.agent_id WHERE a.task_id = ? AND r.state != 'TERMINAL'`, taskId) > 0) {
        fail('TASK_BUSY', 409, 'The Task has active Runs.')
      }
      this.k.prepare('UPDATE tasks SET archived_at = ?, revision = revision + 1, updated_at = ? WHERE id = ?')
        .run(archived ? now() : null, now(), taskId)
      return this.k.getTask(projectId, taskId)
    })
  }

  deleteTask(projectId: string, taskId: string, expectedRevision: number, executorStateId: CleanupIdentity): Document {
    return this.k.write(projectId, refs(['task', taskId]), () => {
      const current = this.k.require('tasks', taskId)
      owned(current, 'project_id', projectId)
      this.k.expect(current, expectedRevision)
      if (current.archived_at === null) fail('TASK_NOT_ARCHIVED', 409, 'Archive the Task before deleting it.')
      return this.#purgeTaskRows(projectId, [taskId], executorStateId)
    })
  }

  purgeArchived(projectId: string, before: string, executorStateId: CleanupIdentity): Document {
    return this.k.write(projectId, refs(['maintenance', projectId]), () => {
      const tasks = this.k.all('SELECT id FROM tasks WHERE project_id = ? AND archived_at IS NOT NULL AND archived_at < ?', projectId, before).map((row) => String(row.id))
      return { purged_tasks: tasks.length, ...this.#purgeTaskRows(projectId, tasks, executorStateId) }
    })
  }

  pendingPurges(projectId: string): readonly Document[] {
    this.k.requireProject(projectId)
    return this.k.all('SELECT * FROM purge_cleanups WHERE project_id = ? ORDER BY created_at, id', projectId).map(doc)
  }

  completePurge(projectId: string, cleanupId: string): void {
    const exists = this.k.prepare('SELECT 1 FROM purge_cleanups WHERE project_id = ? AND id = ?').get(projectId, cleanupId)
    if (exists === undefined) return
    this.k.write(projectId, refs(['maintenance', projectId]), () => {
      this.k.prepare('DELETE FROM purge_cleanups WHERE project_id = ? AND id = ?').run(projectId, cleanupId)
    })
  }

  artifactPathReferenced(relativePath: string): boolean {
    return this.k.count('SELECT COUNT(*) AS count FROM artifacts WHERE relative_path = ?', relativePath) > 0
  }

  snapshot(projectId: string, maxEntities: number): Document {
    const project = this.k.getProject(projectId)
    const rows = runtimeSnapshotRows(this.k.database, projectId, maxEntities)
    return {
      revision: this.k.stateRevision(), project,
      workspaces: rows.workspaces.map(row => this.k.workspace(row)), tasks: rows.tasks.map(doc),
      sessions: rows.sessions.map(doc), agents: rows.agents.map(row => this.k.agent(row)),
      runs: rows.runs.map(doc), calls: rows.calls.map(doc)
    }
  }

  #purgeTaskRows(projectId: string, taskIds: readonly string[], executorIdentity: CleanupIdentity): { readonly orphaned_artifact_paths: readonly string[]; readonly purged_calls: readonly Json[]; readonly cleanup_id: string | null } {
    if (taskIds.length === 0) {
      return { orphaned_artifact_paths: [], purged_calls: [], cleanup_id: null }
    }
    for (const taskId of taskIds) {
      const references = this.k.count(`SELECT COUNT(*) AS count FROM context_items ci JOIN agents target ON target.id = ci.agent_id WHERE ci.kind = 'result' AND target.task_id != ? AND ci.source_id IN (SELECT r.id FROM results r JOIN calls c ON c.id = r.call_id WHERE c.agent_id IN (SELECT id FROM agents WHERE task_id = ?))`, taskId, taskId)
      if (references > 0) fail('TASK_REFERENCED', 409, 'The archived Task has cross-Task Result references.')
    }
    const taskIdsJson = JSON.stringify(taskIds)
    const purgedCalls = this.k.all('SELECT id, workspace_id FROM calls WHERE agent_id IN (SELECT id FROM agents WHERE task_id IN (SELECT value FROM json_each(?)))', taskIdsJson)
      .map((row) => ({ call_id: String(row.id), workspace_id: String(row.workspace_id) }))
    const workspaceIds = [...new Set(purgedCalls.map(call => call.workspace_id))]
    const executorStateId = typeof executorIdentity === 'string' ? executorIdentity : executorIdentity.stateId
    if (purgedCalls.length > 0 && !executorStateId) fail('EXECUTOR_IDENTITY_REQUIRED', 503, 'Executor state identity is required before purge.', { workspace_ids: workspaceIds })
    if (typeof executorIdentity !== 'string' && (Object.keys(executorIdentity.workspaceBindings).length !== workspaceIds.length
      || workspaceIds.some(workspaceId => this.k.getWorkspace(projectId, workspaceId).executor_id !== executorIdentity.workspaceBindings[workspaceId]))) {
      fail('EXECUTOR_STATE_CHANGED', 409, 'The cleanup Workspace bindings changed before purge; no Task was purged.')
    }
    const candidateArtifacts = this.k.all(`
      SELECT DISTINCT a.id, a.relative_path FROM artifacts a WHERE a.id IN (
        SELECT ra.artifact_id FROM result_artifacts ra JOIN results r ON r.id = ra.result_id JOIN calls c ON c.id = r.call_id JOIN agents owner ON owner.id = c.agent_id WHERE owner.task_id IN (SELECT value FROM json_each(?))
      )
    `, taskIdsJson)
    this.k.prepare('DELETE FROM calls WHERE agent_id IN (SELECT id FROM agents WHERE task_id IN (SELECT value FROM json_each(?)))').run(taskIdsJson)
    const removeTask = this.k.prepare('DELETE FROM tasks WHERE id = ?')
    for (const taskId of taskIds) {
      removeTask.run(taskId)
      this.k.temperature.dropScope(`task:${taskId}`)
    }
    const orphanedPaths = new Set<string>()
    const deleteArtifact = this.k.prepare('DELETE FROM artifacts WHERE id = ?')
    for (const artifact of candidateArtifacts) {
      const artifactId = String(artifact.id)
      const linked = this.k.count('SELECT COUNT(*) AS count FROM result_artifacts WHERE artifact_id = ?', artifactId)
      const overridden = this.k.count(`SELECT COUNT(*) AS count FROM context_overrides WHERE target_kind = 'artifact' AND target_id = ?`, artifactId)
      if (linked !== 0 || overridden !== 0) continue
      const relativePath = String(artifact.relative_path)
      deleteArtifact.run(artifactId)
      if (this.k.count('SELECT COUNT(*) AS count FROM artifacts WHERE relative_path = ?', relativePath) === 0) orphanedPaths.add(relativePath)
    }
    const payload = { orphaned_artifact_paths: [...orphanedPaths], purged_calls: purgedCalls }
    const cleanupId = orphanedPaths.size > 0 || purgedCalls.length > 0 ? id('purge') : null
    if (cleanupId !== null) {
      this.k.prepare('INSERT INTO purge_cleanups(id, project_id, executor_state_id, payload_json, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(cleanupId, projectId, executorStateId, encodeJson(payload), now())
    }
    return { ...payload, cleanup_id: cleanupId }
  }
}
