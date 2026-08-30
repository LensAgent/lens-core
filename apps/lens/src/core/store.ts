import { id, json, now, parseJson } from './codec.js'
import {
  fail,
  type Agent,
  type Call,
  type CallState,
  type Change,
  type Json,
  type Message,
  type Project,
  type Task,
  type Workspace
} from './domain.js'
import type { SqliteDatabase } from './database.js'
import type { EventBus } from './events.js'

type Row = Readonly<Record<string, unknown>>

export class Store {
  constructor(
    readonly database: SqliteDatabase,
    readonly events: EventBus
  ) {}

  close(): void {
    this.database.close()
  }

  revision(): number {
    return this.database.prepare('SELECT revision FROM instance WHERE id = 1').pluck().get() as number
  }

  listProjects(includeArchived = false): readonly Project[] {
    const rows = this.database.prepare(`
      SELECT * FROM projects ${includeArchived ? '' : 'WHERE archived_at IS NULL'} ORDER BY updated_at DESC, id
    `).all() as Row[]
    return rows.map(project)
  }

  getProject(projectId: string): Project {
    return project(this.#require('projects', projectId))
  }

  createProject(input: { readonly name: string; readonly paths: readonly string[] }): Project {
    const projectId = id('project')
    const workspaceId = id('workspace')
    const timestamp = now()
    return this.#write(projectId, [{ type: 'project', id: projectId, action: 'created' }, { type: 'workspace', id: workspaceId, action: 'created' }], () => {
      this.database.prepare(`
        INSERT INTO projects(id, name, archived_at, revision, created_at, updated_at) VALUES (?, ?, NULL, 0, ?, ?)
      `).run(projectId, input.name, timestamp, timestamp)
      this.database.prepare(`
        INSERT INTO workspaces(id, project_id, name, paths_json, is_default, revision, created_at, updated_at)
        VALUES (?, ?, 'Default', ?, 1, 0, ?, ?)
      `).run(workspaceId, projectId, json([...input.paths]), timestamp, timestamp)
      return this.getProject(projectId)
    })
  }

  updateProject(projectId: string, expected: number, name: string): Project {
    return this.#write(projectId, [{ type: 'project', id: projectId, action: 'updated' }], () => {
      const current = this.#require('projects', projectId)
      this.#expect(current, expected)
      const timestamp = now()
      this.database.prepare('UPDATE projects SET name = ?, revision = revision + 1, updated_at = ? WHERE id = ?')
        .run(name, timestamp, projectId)
      return this.getProject(projectId)
    })
  }

  setProjectArchived(projectId: string, expected: number, archived: boolean): Project {
    return this.#write(projectId, [{ type: 'project', id: projectId, action: 'updated' }], () => {
      const current = this.#require('projects', projectId)
      this.#expect(current, expected)
      this.database.prepare('UPDATE projects SET archived_at = ?, revision = revision + 1, updated_at = ? WHERE id = ?')
        .run(archived ? now() : null, now(), projectId)
      return this.getProject(projectId)
    })
  }

  listWorkspaces(projectId: string): readonly Workspace[] {
    this.#require('projects', projectId)
    return (this.database.prepare('SELECT * FROM workspaces WHERE project_id = ? ORDER BY is_default DESC, name, id').all(projectId) as Row[])
      .map(workspace)
  }

  getWorkspace(projectId: string, workspaceId: string): Workspace {
    const row = this.#require('workspaces', workspaceId)
    this.#owned(row, projectId)
    return workspace(row)
  }

  createWorkspace(projectId: string, input: { readonly name: string; readonly paths: readonly string[]; readonly isDefault: boolean }): Workspace {
    const workspaceId = id('workspace')
    const timestamp = now()
    return this.#write(projectId, [{ type: 'workspace', id: workspaceId, action: 'created' }], () => {
      this.#requireActiveProject(projectId)
      if (input.isDefault) this.database.prepare('UPDATE workspaces SET is_default = 0 WHERE project_id = ?').run(projectId)
      this.database.prepare(`
        INSERT INTO workspaces(id, project_id, name, paths_json, is_default, revision, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 0, ?, ?)
      `).run(workspaceId, projectId, input.name, json([...input.paths]), input.isDefault ? 1 : 0, timestamp, timestamp)
      return this.getWorkspace(projectId, workspaceId)
    })
  }

  updateWorkspace(projectId: string, workspaceId: string, expected: number, input: { readonly name: string; readonly paths: readonly string[]; readonly isDefault: boolean }): Workspace {
    return this.#write(projectId, [{ type: 'workspace', id: workspaceId, action: 'updated' }], () => {
      const current = this.#require('workspaces', workspaceId)
      this.#owned(current, projectId)
      this.#expect(current, expected)
      if (input.isDefault) this.database.prepare('UPDATE workspaces SET is_default = 0 WHERE project_id = ?').run(projectId)
      this.database.prepare(`
        UPDATE workspaces SET name = ?, paths_json = ?, is_default = ?, revision = revision + 1, updated_at = ? WHERE id = ?
      `).run(input.name, json([...input.paths]), input.isDefault ? 1 : 0, now(), workspaceId)
      return this.getWorkspace(projectId, workspaceId)
    })
  }

  listTasks(projectId: string, includeArchived = false): readonly Task[] {
    this.#require('projects', projectId)
    const rows = this.database.prepare(`
      SELECT * FROM tasks WHERE project_id = ? ${includeArchived ? '' : 'AND archived_at IS NULL'} ORDER BY updated_at DESC, id
    `).all(projectId) as Row[]
    return rows.map(task)
  }

  getTask(projectId: string, taskId: string): Task {
    const row = this.#require('tasks', taskId)
    this.#owned(row, projectId)
    return task(row)
  }

  createTask(projectId: string, title: string): Task {
    const taskId = id('task')
    const timestamp = now()
    return this.#write(projectId, [{ type: 'task', id: taskId, action: 'created' }], () => {
      this.#requireActiveProject(projectId)
      this.database.prepare(`
        INSERT INTO tasks(id, project_id, title, archived_at, revision, created_at, updated_at) VALUES (?, ?, ?, NULL, 0, ?, ?)
      `).run(taskId, projectId, title, timestamp, timestamp)
      return this.getTask(projectId, taskId)
    })
  }

  updateTask(projectId: string, taskId: string, expected: number, title: string): Task {
    return this.#write(projectId, [{ type: 'task', id: taskId, action: 'updated' }], () => {
      const current = this.#require('tasks', taskId)
      this.#owned(current, projectId)
      this.#expect(current, expected)
      this.database.prepare('UPDATE tasks SET title = ?, revision = revision + 1, updated_at = ? WHERE id = ?')
        .run(title, now(), taskId)
      return this.getTask(projectId, taskId)
    })
  }

  setTaskArchived(projectId: string, taskId: string, expected: number, archived: boolean): Task {
    return this.#write(projectId, [{ type: 'task', id: taskId, action: 'updated' }], () => {
      const current = this.#require('tasks', taskId)
      this.#owned(current, projectId)
      this.#expect(current, expected)
      this.database.prepare('UPDATE tasks SET archived_at = ?, revision = revision + 1, updated_at = ? WHERE id = ?')
        .run(archived ? now() : null, now(), taskId)
      return this.getTask(projectId, taskId)
    })
  }

  createAgent(projectId: string, input: { readonly taskId: string; readonly workspaceId: string; readonly parentId?: string; readonly name: string }): Agent {
    const agentId = id('agent')
    const timestamp = now()
    return this.#write(projectId, [{ type: 'agent', id: agentId, action: 'created' }], () => {
      this.getTask(projectId, input.taskId)
      this.getWorkspace(projectId, input.workspaceId)
      if (input.parentId !== undefined) {
        const parent = this.#require('agents', input.parentId)
        if (String(parent.task_id) !== input.taskId) fail('AGENT_NOT_FOUND', 404, 'Parent Agent does not belong to the Task.')
      }
      this.database.prepare(`
        INSERT INTO agents(id, task_id, workspace_id, parent_id, name, status, revision, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 'idle', 0, ?, ?)
      `).run(agentId, input.taskId, input.workspaceId, input.parentId ?? null, input.name, timestamp, timestamp)
      return this.getAgent(projectId, agentId)
    })
  }

  getAgent(projectId: string, agentId: string): Agent {
    const row = this.#requireAgent(agentId)
    this.#ownedTask(row, projectId)
    return agent(row)
  }

  listAgents(projectId: string, taskId: string): readonly Agent[] {
    this.getTask(projectId, taskId)
    return (this.database.prepare('SELECT * FROM agents WHERE task_id = ? ORDER BY created_at, id').all(taskId) as Row[]).map(agent)
  }

  setAgentStatus(projectId: string, agentId: string, status: Agent['status']): Agent {
    return this.#write(projectId, [{ type: 'agent', id: agentId, action: 'updated' }], () => {
      this.getAgent(projectId, agentId)
      this.database.prepare('UPDATE agents SET status = ?, revision = revision + 1, updated_at = ? WHERE id = ?')
        .run(status, now(), agentId)
      return this.getAgent(projectId, agentId)
    })
  }

  appendMessage(projectId: string, agentId: string, role: Message['role'], content: string, metadata: Json | null = null): Message {
    const messageId = id('message')
    const timestamp = now()
    return this.#write(projectId, [{ type: 'message', id: messageId, action: 'created' }], () => {
      this.getAgent(projectId, agentId)
      this.database.prepare(`
        INSERT INTO messages(id, agent_id, role, content, metadata_json, created_at) VALUES (?, ?, ?, ?, ?, ?)
      `).run(messageId, agentId, role, content, metadata === null ? null : json(metadata), timestamp)
      return this.getMessage(projectId, messageId)
    })
  }

  getMessage(projectId: string, messageId: string): Message {
    const row = this.#require('messages', messageId)
    this.#ownedAgent(row, projectId)
    return message(row)
  }

  listMessages(projectId: string, agentId: string): readonly Message[] {
    this.getAgent(projectId, agentId)
    return (this.database.prepare('SELECT * FROM messages WHERE agent_id = ? ORDER BY created_at, id').all(agentId) as Row[]).map(message)
  }

  createCall(projectId: string, input: { readonly workspaceId: string; readonly agentId?: string; readonly capability: string; readonly input: Json }): Call {
    const callId = id('call')
    const timestamp = now()
    return this.#write(projectId, [{ type: 'call', id: callId, action: 'created' }], () => {
      this.getWorkspace(projectId, input.workspaceId)
      if (input.agentId !== undefined) this.getAgent(projectId, input.agentId)
      this.database.prepare(`
        INSERT INTO calls(id, project_id, workspace_id, agent_id, capability, input_json, state, output_json, error, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 'queued', NULL, NULL, ?, ?)
      `).run(callId, projectId, input.workspaceId, input.agentId ?? null, input.capability, json(input.input), timestamp, timestamp)
      return this.getCall(projectId, callId)
    })
  }

  getCall(projectId: string, callId: string): Call {
    const row = this.#require('calls', callId)
    this.#owned(row, projectId)
    return call(row)
  }

  listCalls(projectId: string): readonly Call[] {
    this.#require('projects', projectId)
    return (this.database.prepare('SELECT * FROM calls WHERE project_id = ? ORDER BY created_at DESC, id').all(projectId) as Row[]).map(call)
  }

  transitionCall(projectId: string, callId: string, from: CallState, to: CallState, output: Json | null = null, error: string | null = null): Call {
    return this.#write(projectId, [{ type: 'call', id: callId, action: 'updated' }], () => {
      const current = this.getCall(projectId, callId)
      if (current.state !== from) fail('CALL_STATE_CONFLICT', 409, 'The Call state changed before this operation could run.')
      this.database.prepare('UPDATE calls SET state = ?, output_json = ?, error = ?, updated_at = ? WHERE id = ?')
        .run(to, output === null ? null : json(output), error, now(), callId)
      return this.getCall(projectId, callId)
    })
  }

  snapshot(projectId: string): Readonly<Record<string, Json>> {
    const project = this.getProject(projectId)
    const tasks = this.listTasks(projectId, true)
    const workspaces = this.listWorkspaces(projectId)
    const agents = tasks.flatMap((entry) => this.listAgents(projectId, entry.id))
    return {
      revision: this.revision(),
      project: project as unknown as Json,
      workspaces: workspaces as unknown as Json,
      tasks: tasks as unknown as Json,
      agents: agents as unknown as Json,
      calls: this.listCalls(projectId) as unknown as Json
    }
  }

  #write<T>(projectId: string, changes: readonly Change[], work: () => T): T {
    const transaction = this.database.transaction(() => {
      const value = work()
      this.database.prepare('UPDATE instance SET revision = revision + 1 WHERE id = 1').run()
      return { value, revision: this.revision() }
    })
    const result = transaction()
    this.events.publish({ projectId, revision: result.revision, changes })
    return result.value
  }

  #require(table: 'projects' | 'workspaces' | 'tasks' | 'agents' | 'messages' | 'calls', entityId: string): Row {
    const row = this.database.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(entityId) as Row | undefined
    if (row === undefined) fail(`${table.slice(0, -1).toUpperCase()}_NOT_FOUND`, 404, 'The requested resource does not exist.')
    return row
  }

  #requireActiveProject(projectId: string): void {
    if (this.getProject(projectId).archivedAt !== null) fail('PROJECT_ARCHIVED', 409, 'The Project is archived.')
  }

  #requireAgent(agentId: string): Row {
    return this.#require('agents', agentId)
  }

  #expect(row: Row, revision: number): void {
    if (Number(row.revision) !== revision) fail('REVISION_CONFLICT', 409, 'The resource was changed by another operation.')
  }

  #owned(row: Row, projectId: string): void {
    if (String(row.project_id) !== projectId) fail('PROJECT_NOT_FOUND', 404, 'The requested resource does not belong to the Project.')
  }

  #ownedTask(row: Row, projectId: string): void {
    const taskRow = this.#require('tasks', String(row.task_id))
    this.#owned(taskRow, projectId)
  }

  #ownedAgent(row: Row, projectId: string): void {
    const agentRow = this.#require('agents', String(row.agent_id))
    this.#ownedTask(agentRow, projectId)
  }
}

function project(row: Row): Project {
  return { id: String(row.id), name: String(row.name), archivedAt: nullable(row.archived_at), revision: Number(row.revision), createdAt: String(row.created_at), updatedAt: String(row.updated_at) }
}

function workspace(row: Row): Workspace {
  const paths = parseJson(String(row.paths_json))
  return { id: String(row.id), projectId: String(row.project_id), name: String(row.name), paths: Array.isArray(paths) ? paths.map(String) : [], isDefault: Number(row.is_default) === 1, revision: Number(row.revision), createdAt: String(row.created_at), updatedAt: String(row.updated_at) }
}

function task(row: Row): Task {
  return { id: String(row.id), projectId: String(row.project_id), title: String(row.title), archivedAt: nullable(row.archived_at), revision: Number(row.revision), createdAt: String(row.created_at), updatedAt: String(row.updated_at) }
}

function agent(row: Row): Agent {
  return { id: String(row.id), taskId: String(row.task_id), workspaceId: String(row.workspace_id), parentId: nullable(row.parent_id), name: String(row.name), status: String(row.status) as Agent['status'], revision: Number(row.revision), createdAt: String(row.created_at), updatedAt: String(row.updated_at) }
}

function message(row: Row): Message {
  return { id: String(row.id), agentId: String(row.agent_id), role: String(row.role) as Message['role'], content: String(row.content), metadata: parseJson(nullable(row.metadata_json)), createdAt: String(row.created_at) }
}

function call(row: Row): Call {
  return { id: String(row.id), projectId: String(row.project_id), workspaceId: String(row.workspace_id), agentId: nullable(row.agent_id), capability: String(row.capability), input: parseJson(String(row.input_json)) ?? {}, state: String(row.state) as CallState, output: parseJson(nullable(row.output_json)), error: nullable(row.error), createdAt: String(row.created_at), updatedAt: String(row.updated_at) }
}

function nullable(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') return value
  if (typeof value === 'number') return String(value)
  fail('DATABASE_CORRUPT', 503, 'A database value has an invalid type.')
}
