import { digest } from '../core/codec.js'
import { fail, type CapabilityAdapter, type CapabilityInvocation, type CapabilityOutput, type Json } from '../core/domain.js'
import type { Store } from '../store/store.js'
import { type ExecutorClient, executorCapabilities } from './executor.js'
import { capabilityManifest } from '../runtime/manifests.js'
import type { RegisteredCapability } from '../runtime/capabilities.js'
import { routedExecutorInputs, workspaceInputs } from '../runtime/tool-inputs.js'
import { workspaceOutputs } from '../runtime/tool-outputs.js'
import { structuredOutput } from '../runtime/tool-schema.js'
import { SCOPED_CLEANUP_PREFIX, type ScopedCleanupExecutor } from '../runtime/cleanup.js'

export type ExecutorId = string

/** Workspace bindings, not path syntax or model declarations, select the machine. */
export class ExecutorRouter implements CapabilityAdapter {
  readonly id = 'executor'
  constructor(readonly store: Store, readonly remote: ExecutorClient, readonly local?: ExecutorClient, readonly additional: ReadonlyMap<string, ExecutorClient> = new Map()) {}

  endpoint(id: ExecutorId): ExecutorClient {
    if (id === 'remote') return this.remote
    const configured = this.additional.get(id)
    if (configured) return configured
    if (id !== 'local') fail('EXECUTOR_NOT_CONFIGURED', 409, 'The Workspace Executor is not configured. Its files were not routed elsewhere.')
    if (!this.local) fail('LOCAL_EXECUTOR_NOT_CONFIGURED', 409, 'Configure a loopback local Executor before selecting local folders.')
    return this.local
  }

  workspace(projectId: string, workspaceId: string): ExecutorClient {
    const id = this.store.getWorkspace(projectId, workspaceId).executor_id
    if (typeof id !== 'string') fail('EXECUTOR_NOT_CONFIGURED', 409, 'Workspace Executor binding is invalid.')
    return this.endpoint(id)
  }

  async execute(invocation: CapabilityInvocation): Promise<CapabilityOutput> {
    if (invocation.capabilityId === 'list_workspaces') return structuredOutput({ workspaces: this.store.listWorkspaces(invocation.projectId) })
    const input = invocation.arguments as Readonly<Record<string, Json>>
    const targetId = typeof input.source_workspace_id === 'string' ? input.source_workspace_id : invocation.workspaceId
    const workspace = this.store.getWorkspace(invocation.projectId, targetId)
    if (invocation.capabilityId === 'git_worktree_create') {
      const destinationId = input.target_workspace_id
      if (typeof destinationId !== 'string' || !Number.isSafeInteger(input.source_root_index) || !Number.isSafeInteger(input.target_root_index)) fail('INVALID_INPUT', 400, 'Worktree Workspace roots are invalid.')
      const destination = this.store.getWorkspace(invocation.projectId, destinationId)
      if (destination.executor_id !== workspace.executor_id) fail('WORKTREE_EXECUTOR_MISMATCH', 409, 'Source and destination Workspaces must use the same Executor.')
      const sourcePaths = Array.isArray(workspace.paths) ? workspace.paths.filter((value): value is string => typeof value === 'string') : []
      const targetPaths = Array.isArray(destination.paths) ? destination.paths.filter((value): value is string => typeof value === 'string') : []
      const source = sourcePaths[Number(input.source_root_index)], target = targetPaths[Number(input.target_root_index)]
      if (typeof source !== 'string' || typeof target !== 'string') fail('INVALID_INPUT', 400, 'Worktree Workspace roots are invalid.')
      if (typeof workspace.executor_id !== 'string') fail('EXECUTOR_NOT_CONFIGURED', 409, 'Workspace Executor binding is invalid.')
      const output = await this.endpoint(workspace.executor_id).execute({ ...invocation, workspaceId: targetId, workspacePaths: [source, target], fullAccess: false })
      const content = jsonObject(output.content)
      const result = content === null ? null : jsonObject(content.structured_content)
      if (result === null) fail('RESULT_NORMALIZATION_FAILED', 422, 'Worktree creation returned an invalid result.')
      return { ...output, content: { structured_content: { ...result, source_root: source, target_root: target, executor_id: workspace.executor_id } } }
    }
    if (targetId !== invocation.workspaceId && !['read_pdf', 'read_file', 'view_image', 'glob', 'grep'].includes(invocation.capabilityId)) {
      fail('WORKSPACE_WRITE_DENIED', 403, 'Cross-Workspace operations are read-only.')
    }
    const paths = Array.isArray(workspace.paths) ? workspace.paths.filter((value): value is string => typeof value === 'string') : []
    return this.workspace(invocation.projectId, targetId).execute({ ...invocation, workspaceId: targetId, workspacePaths: paths,
      // A mount never inherits the active Workspace's full-access escape hatch.
      fullAccess: targetId === invocation.workspaceId && invocation.fullAccess === true })
  }

  capabilities(): readonly RegisteredCapability[] {
    const discovery = {
      id: 'list_workspaces', title: 'List Project Workspaces', description: 'List Project Workspace IDs, execution endpoints and paths. Use source_workspace_id on read_file/read_pdf/view_image/glob/grep to retrieve source material from another Workspace. Write reports in the active local Workspace. Listing does not guarantee access or complete search coverage.',
      adapterId: 'executor', effect: 'read_only' as const, loadMode: 'eager' as const, outputLimitBytes: 65536, defaultAssignment: 'all_new_agents' as const,
      inputSchema: workspaceInputs.list_workspaces,
      outputSchema: workspaceOutputs.list_workspaces
    }
    return [{ definition: discovery, adapter: this, manifest: capabilityManifest(discovery), claims: () => [] }, ...executorCapabilities(this.remote).map(capability => {
      const schemas: Readonly<Record<string, Readonly<Record<string, Json>>>> = routedExecutorInputs
      const schema = schemas[capability.definition.id]
      const definition = schema === undefined ? capability.definition : { ...capability.definition,
        description: `${capability.definition.description} Defaults to the active Workspace. To read a different Workspace in this Project, set source_workspace_id from list_workspaces; never infer the machine from a path.`,
        inputSchema: schema
      }
      return { ...capability, definition, adapter: this, manifest: capabilityManifest(definition) }
    })]
  }

  async health(): Promise<Json> {
    if (!this.local && this.additional.size === 0) return this.remote.health()
    const endpoints = new Map([['remote', this.remote], ...this.additional])
    if (this.local) endpoints.set('local', this.local)
    const states = await Promise.all([...endpoints].map(async ([id, client]) => [id, stateId(await client.health())] as const))
    return { state_id: digest(Object.fromEntries(states)) }
  }

  async forWorkspaces(workspaceIds: readonly string[]): Promise<ScopedCleanupExecutor> {
    const workspaceBindings = Object.fromEntries([...new Set(workspaceIds)].sort().map(workspaceId => {
      const workspace = this.store.workspaceOwner(workspaceId)
      const executorId = this.store.getWorkspace(workspace.projectId, workspaceId).executor_id
      if (typeof executorId !== 'string') fail('EXECUTOR_NOT_CONFIGURED', 409, 'Workspace Executor binding is invalid.')
      return [workspaceId, executorId]
    }))
    const endpoints = new Map(Object.values(workspaceBindings).map(id => [id, this.endpoint(id)]))
    const states = Object.fromEntries(await Promise.all([...endpoints].map(async ([id, client]) => [id, stateId(await client.health())] as const)))
    const assertBinding = (workspaceId: string): ExecutorClient => {
      const expected = workspaceBindings[workspaceId]
      const workspace = this.store.workspaceOwner(workspaceId)
      if (expected === undefined || this.store.getWorkspace(workspace.projectId, workspaceId).executor_id !== expected) {
        fail('EXECUTOR_STATE_CHANGED', 409, 'The cleanup Workspace Executor binding changed.')
      }
      return endpoints.get(expected) as ExecutorClient
    }
    for (const workspaceId of Object.keys(workspaceBindings)) assertBinding(workspaceId)
    return {
      stateId: `${SCOPED_CLEANUP_PREFIX}${digest({ workspaceBindings, states })}`,
      workspaceBindings,
      // Keep the client that supplied the checked state identity. Never route a pending
      // deletion to a new binding after an intervening asynchronous filesystem operation.
      deleteCallHistory: async (workspaceId, callIds, signal) => assertBinding(workspaceId).deleteCallHistory(workspaceId, callIds, signal)
    }
  }

  async deleteCallHistory(workspaceId: string, callIds: readonly string[]): Promise<Json> {
    const workspace = this.store.workspaceOwner(workspaceId)
    return this.workspace(workspace.projectId, workspaceId).deleteCallHistory(workspaceId, callIds)
  }
}

function stateId(value: Json): string {
  if (typeof value !== 'object' || value === null || !('state_id' in value) || typeof value.state_id !== 'string' || value.state_id.length === 0) fail('EXECUTOR_IDENTITY_REQUIRED', 503, 'Executor state identity is unavailable.')
  return value.state_id
}

function jsonObject(value: Json | undefined): Readonly<Record<string, Json>> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Readonly<Record<string, Json>> : null
}
