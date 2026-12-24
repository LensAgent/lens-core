import { resolve } from 'node:path'
import { ownEntry } from '../../config/lookup.js'
import type { HarnessConfig } from '../../config/schema.js'
import { digest, expectedRevision, integer, optionalText, text } from '../../core/codec.js'
import { fail, type Json } from '../../core/domain.js'
import { authorityAllows } from '../../contracts/authorization.js'
import { initialCapabilities, roleSettings } from '../../runtime/agent-defaults.js'
import { applyPurge, commitPurge } from '../../runtime/cleanup.js'
import { resolveReasoningEffort } from '../../runtime/profile.js'
import {
  archiveMode,
  body,
  executorId,
  jsonObject,
  param,
  paths,
  projectExecutorOperation,
  query,
  queryRevision,
  stringValue,
  validatedWorkspacePaths,
  validateWorkspacePaths,
  wholePage
} from '../helpers.js'
import type { Dependencies, RouteKit } from '../types.js'

export function registerProjectRoutes(kit: RouteKit): void {
  const { dependencies, route, project, requestAuthority, page, ingressCommand, endpoint, replyClientSignal } = kit

  route('GET', '/api/v1/projects', (request) => {
    const authority = requestAuthority(request)
    const listed = dependencies.store.listProjects(page(request), archiveMode(request), authority.projectIds)
    return { data: { ...listed, items: listed.items.filter(item => authorityAllows(authority, 'project.read', stringValue(item.id))) } }
  })
  route('GET', '/api/v1/executors', () => {
    const config = dependencies.config.current.config
    const defaultWorkspacePath = resolve(dependencies.config.root, 'workspace')
    const entries = [
      {
        executor_id: 'remote',
        name: config.executor.sharedFilesystem === true && !dependencies.localExecutor ? 'This computer' : 'Primary Executor',
        is_local: config.executor.sharedFilesystem === true && !dependencies.localExecutor,
        default_workspace_path: config.executor.sharedFilesystem === true ? defaultWorkspacePath : null
      },
      ...(dependencies.localExecutor ? [{ executor_id: 'local', name: 'This computer', is_local: true, default_workspace_path: defaultWorkspacePath }] : []),
      ...Object.entries(config.executors ?? {}).map(([id, value]) => ({ executor_id: id, name: value.name, is_local: false, default_workspace_path: null }))
    ]
    return { data: { items: entries } }
  })
  route('GET', '/api/v1/projects/browse', async (request, reply) => ({
    data: await projectExecutorOperation(() => endpoint(query(request).executor_id).browse(optionalText(query(request).path, 'path') ?? '.', replyClientSignal(request, reply)))
  }))
  route('POST', '/api/v1/projects/browse/open', async (request, reply) => ({
    data: await endpoint(body(request).executor_id).open(paths(body(request).workspace_paths), text(body(request).path, 'path'), replyClientSignal(request, reply))
  }))
  route('POST', '/api/v1/projects/choose-folder', async (request, reply) => {
    const selected = executorId(body(request).executor_id)
    const isLocal = selected === 'local' ? dependencies.localExecutor !== undefined : selected === 'remote' && dependencies.config.current.config.executor.sharedFilesystem === true && !dependencies.localExecutor
    if (!isLocal) fail('NATIVE_FOLDER_PICKER_LOCAL_ONLY', 400, 'Native folder selection is only available on this computer. Enter a remote folder path manually.')
    return { data: await projectExecutorOperation(() => endpoint(selected).chooseFolder(optionalText(body(request).initial_path, 'initial_path'), replyClientSignal(request, reply))) }
  })
  route('POST', '/api/v1/projects', async (request, reply) => {
    const input = body(request)
    const workspacePaths = paths(input.workspace_paths ?? input.paths)
    const selected = executorId(input.executor_id)
    const validation = await validateWorkspacePaths({ executor: endpoint(selected) }, workspacePaths, input.create_if_missing === true)
    dependencies.pair.validateAuthority(requestAuthority(request), 'project.create')
    return reply.status(201).send({ data: dependencies.store.createProject(text(input.name, 'name', 256), validatedWorkspacePaths(validation), selected) })
  })
  route('GET', '/api/v1/projects/:project_id', (request) => ({ data: dependencies.store.projectDetail(param(request, 'project_id')) }))
  route('PATCH', '/api/v1/projects/:project_id', (request) => ({
    data: dependencies.store.updateProject(
      param(request, 'project_id'),
      expectedRevision(body(request).expected_revision),
      text(body(request).name, 'name', 256),
      body(request).max_subagent_depth === undefined ? undefined : integer(body(request).max_subagent_depth, 'max_subagent_depth')
    )
  }))
  route('GET', '/api/v1/projects/:project_id/skills', async (request) => {
    const projectId = param(request, 'project_id')
    await dependencies.runtime(projectId).ensureSkills(true)
    return { data: projectSkills(dependencies, projectId) }
  })
  route('PUT', '/api/v1/projects/:project_id/skills', async (request) => {
    const projectId = param(request, 'project_id')
    const value = body(request).disabled_skill_ids
    if (!Array.isArray(value)) fail('INVALID_INPUT', 400, 'disabled_skill_ids must be an array.')
    const ids = value.map(entry => text(entry, 'disabled_skill_ids'))
    const runtime = dependencies.runtime(projectId)
    const previous = runtime.capabilitiesDigest()
    dependencies.store.replaceDisabledSkills(projectId, expectedRevision(body(request).expected_project_revision), ids)
    await runtime.ensureSkills(true)
    const current = runtime.capabilitiesDigest()
    if (current !== previous) {
      dependencies.events.emit(projectId, dependencies.store.stateRevision(), 'runtime.notice', {
        code: 'snapshot_required', component: 'capabilities', project_capabilities_digest: current
      })
    }
    return { data: projectSkills(dependencies, projectId) }
  })
  route('POST', '/api/v1/projects/:project_id/archive', (request) => ({ data: dependencies.store.archiveProject(param(request, 'project_id'), expectedRevision(body(request).expected_revision), true) }))
  route('POST', '/api/v1/projects/:project_id/restore', (request) => ({ data: dependencies.store.archiveProject(param(request, 'project_id'), expectedRevision(body(request).expected_revision), false) }))
  route('GET', '/api/v1/projects/:project_id/workspaces', (request) => ({ data: wholePage(dependencies.store.listWorkspaces(param(request, 'project_id')), dependencies) }))
  route('POST', '/api/v1/projects/:project_id/workspaces', async (request, reply) => {
    const projectId = param(request, 'project_id')
    const input = body(request)
    const workspacePaths = paths(input.paths)
    const selected = executorId(input.executor_id)
    const validation = await validateWorkspacePaths({ executor: endpoint(selected) }, workspacePaths, input.create_if_missing === true)
    dependencies.pair.validateAuthority(requestAuthority(request), 'project.write', projectId)
    const workspace = dependencies.store.createWorkspace(projectId, text(input.name, 'name', 256), validatedWorkspacePaths(validation), input.is_default === true, selected)
    dependencies.refreshProject(projectId)
    return reply.status(201).send({ data: workspace })
  })
  route('GET', '/api/v1/projects/:project_id/workspaces/:workspace_id', (request) => ({ data: dependencies.store.getWorkspace(param(request, 'project_id'), param(request, 'workspace_id')) }))
  route('GET', '/api/v1/projects/:project_id/workspaces/:workspace_id/shells', async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    const projectId = param(request, 'project_id')
    const workspaceId = param(request, 'workspace_id')
    const workspace = dependencies.store.getWorkspace(projectId, workspaceId)
    const workspacePaths = Array.isArray(workspace.paths) ? workspace.paths.filter((entry): entry is string => typeof entry === 'string') : []
    const executor = dependencies.executorRouter?.workspace(projectId, workspaceId) ?? dependencies.executor
    return { data: await projectExecutorOperation(() => executor.listShells(projectId, workspaceId, workspacePaths, replyClientSignal(request, reply))) }
  })
  route('PATCH', '/api/v1/projects/:project_id/workspaces/:workspace_id', async (request) => {
    const projectId = param(request, 'project_id')
    const input = body(request)
    const workspacePaths = paths(input.paths)
    const existing = dependencies.store.getWorkspace(projectId, param(request, 'workspace_id'))
    if (input.executor_id !== undefined && input.executor_id !== existing.executor_id) fail('WORKSPACE_EXECUTOR_IMMUTABLE', 409, 'Create another Workspace to change execution endpoint.')
    const validation = await validateWorkspacePaths({ executor: endpoint(existing.executor_id) }, workspacePaths, input.create_if_missing === true)
    dependencies.pair.validateAuthority(requestAuthority(request), 'project.write', projectId)
    const workspace = dependencies.store.updateWorkspace(projectId, param(request, 'workspace_id'), expectedRevision(input.expected_revision), text(input.name, 'name', 256), validatedWorkspacePaths(validation), input.is_default === true)
    dependencies.refreshProject(projectId)
    return { data: workspace }
  })
  route('DELETE', '/api/v1/projects/:project_id/workspaces/:workspace_id', (request) => {
    const projectId = param(request, 'project_id')
    dependencies.store.deleteWorkspace(projectId, param(request, 'workspace_id'), queryRevision(request))
    dependencies.refreshProject(projectId)
    return { data: { ok: true } }
  })
  route('GET', '/api/v1/projects/:project_id/tasks', (request) => ({ data: dependencies.store.listTasks(param(request, 'project_id'), page(request), query(request).archived === 'all') }))
  route('POST', '/api/v1/projects/:project_id/tasks', (request, reply) => reply.status(201).send({ data: dependencies.store.createTask(param(request, 'project_id'), text(body(request).title, 'title', 256)) }))

  route('GET', '/api/v1/tasks', (request) => ({ data: dependencies.store.listTasks(project(request), page(request), query(request).archived === 'all') }))
  route('POST', '/api/v1/tasks', (request, reply) => reply.status(201).send({ data: dependencies.store.createTask(project(request), text(body(request).title, 'title', 256)) }))
  route('GET', '/api/v1/tasks/:task_id', (request) => ({ data: dependencies.store.taskDetail(project(request), param(request, 'task_id')) }))
  route('PATCH', '/api/v1/tasks/:task_id', (request) => ({ data: dependencies.store.updateTask(project(request), param(request, 'task_id'), expectedRevision(body(request).expected_revision), text(body(request).title, 'title', 256)) }))
  route('POST', '/api/v1/tasks/:task_id/archive', (request) => ({ data: dependencies.store.archiveTask(project(request), param(request, 'task_id'), expectedRevision(body(request).expected_revision), true) }))
  route('POST', '/api/v1/tasks/:task_id/restore', (request) => ({ data: dependencies.store.archiveTask(project(request), param(request, 'task_id'), expectedRevision(body(request).expected_revision), false) }))
  route('DELETE', '/api/v1/tasks/:task_id', async (request) => {
    const projectId = project(request)
    const purged = await commitPurge(dependencies.executorRouter ?? dependencies.executor, stateId => {
      dependencies.pair.validateAuthority(requestAuthority(request), 'project.write', projectId)
      return dependencies.store.deleteTask(projectId, param(request, 'task_id'), queryRevision(request), stateId)
    })
    if (typeof purged.cleanup_id === 'string') {
      await applyPurge(projectId, dependencies.store, dependencies.artifacts, dependencies.executorRouter ?? dependencies.executor, purged.cleanup_id)
    }
    return { data: { ok: true } }
  })
  route('GET', '/api/v1/tasks/:task_id/sessions', (request) => ({ data: dependencies.store.listSessions(project(request), param(request, 'task_id'), page(request), query(request).archived === 'all') }))
  route('POST', '/api/v1/tasks/:task_id/sessions', async (request, reply) => {
    const projectId = project(request)
    const taskId = param(request, 'task_id')
    const input = body(request)
    const title = text(input.title, 'title', 256)
    const defaults = await agentDefaults(dependencies, projectId, 'agent', input)
    const requestedPrompt = input.initial_prompt === '' ? '' : optionalText(input.initial_prompt, 'initial_prompt')
    const configuredPrompt = dependencies.config.current.config.userPrompts?.initial
    const selectedPrompt = requestedPrompt ?? configuredPrompt?.content
    const initialPrompt = selectedPrompt === '' ? undefined : selectedPrompt
    const initialMessage = optionalText(input.initial_message, 'initial_message')
    const payload = {
      task_id: taskId,
      title,
      model: defaults.model,
      model_reasoning_effort: defaults.modelReasoningEffort,
      policy_preset: defaults.policyPreset,
      initial_prompt: requestedPrompt ?? null,
      initial_message: initialMessage ?? null,
      agent_name: optionalText(input.agent_name, 'agent_name', 256) ?? title
    }
    const command = ingressCommand(request, 'session.create', payload, 'SESSION_REQUEST_KEY_REQUIRED')
    const created = dependencies.store.createSessionWithAgent(projectId, {
      taskId,
      title,
      agentName: optionalText(input.agent_name, 'agent_name', 256) ?? title,
      ...defaults,
      ...(initialPrompt === undefined ? {} : { initialPrompt }),
      ...(initialPrompt === undefined ? {} : requestedPrompt === undefined && configuredPrompt !== undefined
        ? { initialPromptSource: 'config' as const, initialPromptVersion: configuredPrompt.version }
        : { initialPromptSource: 'request' as const }),
      ...(initialMessage === undefined ? {} : { initialMessage }),
      ingress: command
    })
    const agent = jsonObject(created.agent) ? created.agent : null
    if (agent !== null && typeof agent.id === 'string' && created.run !== null) dependencies.runtime(projectId).agents.wake(projectId, agent.id)
    return reply.status(201).send({ data: created })
  })
  route('GET', '/api/v1/tasks/:task_id/agents', (request) => ({ data: wholePage(dependencies.store.listAgents(project(request), 'task_id', param(request, 'task_id')), dependencies) }))
  route('POST', '/api/v1/tasks/:task_id/agents', async (request, reply) => reply.status(201).send({ data: await createAgent(dependencies, project(request), param(request, 'task_id'), body(request)) }))

  route('GET', '/api/v1/sessions/:session_id', (request) => ({ data: dependencies.store.sessionDetail(project(request), param(request, 'session_id')) }))
  route('PATCH', '/api/v1/sessions/:session_id', (request) => ({ data: dependencies.store.updateSession(project(request), param(request, 'session_id'), expectedRevision(body(request).expected_revision), text(body(request).title, 'title', 256)) }))
  route('POST', '/api/v1/sessions/:session_id/archive', (request) => ({ data: dependencies.store.archiveSession(project(request), param(request, 'session_id'), expectedRevision(body(request).expected_revision), true) }))
  route('POST', '/api/v1/sessions/:session_id/restore', (request) => ({ data: dependencies.store.archiveSession(project(request), param(request, 'session_id'), expectedRevision(body(request).expected_revision), false) }))
  route('GET', '/api/v1/sessions/:session_id/snapshot', (request) => ({ data: dependencies.store.sessionSnapshot(project(request), param(request, 'session_id')) }))
  route('GET', '/api/v1/sessions/:session_id/timeline', (request) => ({ data: dependencies.store.sessionTimeline(project(request), param(request, 'session_id'), page(request)) }))
  route('GET', '/api/v1/sessions/:session_id/agents', (request) => ({ data: wholePage(dependencies.store.listAgents(project(request), 'session_id', param(request, 'session_id')), dependencies) }))
  route('POST', '/api/v1/sessions/:session_id/agents', async (request, reply) => {
    const session = dependencies.store.getSession(project(request), param(request, 'session_id'))
    return reply.status(201).send({ data: await createAgent(dependencies, project(request), stringValue(session.task_id), { ...body(request), session_id: session.id }) })
  })
}

async function createAgent(dependencies: Dependencies, projectId: string, taskId: string, input: Readonly<Record<string, unknown>>): Promise<Readonly<Record<string, Json>>> {
  const roleName = input.parent_agent_id === undefined ? 'agent' : 'subagent'
  const defaults = await agentDefaults(dependencies, projectId, roleName, input)
  const sessionId = typeof input.session_id === 'string'
    ? input.session_id
    : stringValue(dependencies.store.listSessions(projectId, taskId, { limit: 1 }).items[0]?.id ?? dependencies.store.createSession(projectId, taskId, 'Session').id)
  return dependencies.store.createAgent(projectId, {
    taskId,
    sessionId,
    ...(typeof input.parent_agent_id === 'string' ? { parentAgentId: input.parent_agent_id } : {}),
    name: text(input.name, 'name', 256),
    ...defaults
  })
}

function projectSkills(dependencies: Dependencies, projectId: string): Readonly<Record<string, Json>> {
  const project = dependencies.store.getProject(projectId)
  if (typeof project.revision !== 'number') fail('DATABASE_CORRUPT', 503, 'The Project revision is invalid.')
  const runtime = dependencies.runtime(projectId)
  const discovery = runtime.skillDiscovery()
  const snapshots = dependencies.store.skillSnapshotDigests(projectId)
  const skills = runtime.registry.discoveredSkills().map(definition => {
    const source = ownEntry(discovery.sources, definition.id)
    const currentDigest = definition.promptText === undefined ? null : digest(definition.promptText)
    const outdated = new Set(snapshots.flatMap(snapshot => snapshot.capability_id === definition.id && typeof snapshot.content_digest === 'string'
      && currentDigest !== null && snapshot.content_digest !== currentDigest && typeof snapshot.agent_id === 'string' ? [snapshot.agent_id] : []))
    return {
      capability_id: definition.id, name: definition.title, description: definition.description,
      outdated_agents: outdated.size,
      ...(source === undefined ? {} : { source: { workspace_index: source.workspace_index, path: source.path } })
    }
  })
  const issues = discovery.issues.map(issue => ({
    code: issue.code,
    source: { workspace_index: issue.source.workspace_index, path: issue.source.path },
    ...(issue.retained === undefined ? {} : { retained: issue.retained }),
    ...(issue.reason === undefined ? {} : { reason: issue.reason }),
    ...(issue.capability_id === undefined ? {} : { capability_id: issue.capability_id }),
    ...(issue.selected_source === undefined ? {} : { selected_source: { workspace_index: issue.selected_source.workspace_index, path: issue.selected_source.path } })
  }))
  return {
    project_revision: project.revision, disabled_skill_ids: dependencies.store.disabledSkills(projectId), skills,
    discovery_available: discovery.available, unshared_executors: discovery.unsharedExecutors, issues
  }
}

export function requestRole(config: HarnessConfig, roleName: 'agent' | 'subagent', input: Readonly<Record<string, unknown>>) {
  const defaults = roleSettings(config, roleName)
  return {
    model: typeof input.model_reference === 'string' ? input.model_reference : typeof input.model === 'string' ? input.model : defaults.model,
    modelReasoningEffort: typeof input.model_reasoning_effort === 'string' ? input.model_reasoning_effort : defaults.modelReasoningEffort,
    policyPreset: typeof input.policy_preset === 'string' ? input.policy_preset : defaults.policyPreset
  }
}

async function agentDefaults(dependencies: Dependencies, projectId: string, roleName: 'agent' | 'subagent', input: Readonly<Record<string, unknown>>) {
  const runtime = dependencies.runtime(projectId)
  await runtime.ensureSkills()
  const config = dependencies.config.current.config
  const settings = requestRole(config, roleName, input)
  dependencies.models.resolve(settings.model)
  resolveReasoningEffort(config, settings.model, settings.modelReasoningEffort)
  return { ...settings, ...initialCapabilities(config, roleName, settings.policyPreset, runtime.registry, dependencies.store, projectId) }
}
