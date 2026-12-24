import { fail, LensError, type Json } from '../core/domain.js'
import type { ExecutorClient } from '../adapters/executor.js'
import type { CleanupIdentity, Document, ScopedCleanupIdentity, Store } from '../store/store.js'
import type { ArtifactStore } from './artifacts.js'

export const SCOPED_CLEANUP_PREFIX = 'workspace-v1:'
export type ScopedCleanupExecutor = ScopedCleanupIdentity & Pick<ExecutorClient, 'deleteCallHistory'>
export type CleanupExecutor = Pick<ExecutorClient, 'health' | 'deleteCallHistory'> & {
  readonly forWorkspaces?: (workspaceIds: readonly string[]) => Promise<ScopedCleanupExecutor>
}

// Store rejects a purge needing identity inside its transaction, so nothing is committed or
// published before this fallback. Running it again also rechecks ownership and revisions.
export async function commitPurge(executor: CleanupExecutor, purge: (identity: CleanupIdentity) => Document): Promise<Document> {
  try { return purge('') }
  catch (error) {
    if (!(error instanceof LensError) || error.code !== 'EXECUTOR_IDENTITY_REQUIRED') throw error
    if (executor.forWorkspaces !== undefined) {
      const workspaceIds = error.details.workspace_ids
      if (!Array.isArray(workspaceIds) || workspaceIds.some(value => typeof value !== 'string')) fail('EXECUTOR_IDENTITY_REQUIRED', 503, 'The cleanup Workspace scope is unavailable; no Task was purged.')
      return purge(await executor.forWorkspaces(workspaceIds as readonly string[]))
    }
  }
  return purge(await executorStateId(executor))
}

async function executorStateId(executor: CleanupExecutor): Promise<string> {
  const health = await executor.health()
  if (typeof health !== 'object' || health === null || !('state_id' in health) || typeof health.state_id !== 'string' || health.state_id.length === 0) {
    fail('EXECUTOR_IDENTITY_REQUIRED', 503, 'Executor state identity is unavailable; no Task was purged.')
  }
  return health.state_id
}

export async function applyPurge(projectId: string, store: Store, artifacts: ArtifactStore, executor: CleanupExecutor, cleanupId?: string, signal?: AbortSignal): Promise<{ readonly deleted: number; readonly failed: number }> {
  let deleted = 0
  const failures: { cleanup_id: Json; cause: string }[] = []
  for (const entry of store.pendingPurges(projectId)) {
    if (signal?.aborted === true) break
    if (cleanupId !== undefined && entry.id !== cleanupId) continue
    try {
      if (typeof entry.id !== 'string') fail('DATABASE_CORRUPT', 503, 'Cleanup identity is invalid.')
      const payload = entry.payload as Document
      const calls = byWorkspace(payload.purged_calls)
      let target: Pick<ExecutorClient, 'deleteCallHistory'> = executor
      if (calls.size > 0) {
        let stateId: string
        if (typeof entry.executor_state_id === 'string' && entry.executor_state_id.startsWith(SCOPED_CLEANUP_PREFIX)) {
          if (executor.forWorkspaces === undefined) fail('EXECUTOR_IDENTITY_REQUIRED', 503, 'Workspace-scoped cleanup requires its original Executor router.')
          const scoped = await executor.forWorkspaces([...calls.keys()])
          target = scoped
          stateId = scoped.stateId
        } else {
          // Old persisted intents contain only the all-endpoint digest. Retain its exact
          // verification rule rather than silently weakening identity checks during upgrade.
          stateId = await executorStateId(executor)
        }
        if (stateId !== entry.executor_state_id) fail('EXECUTOR_STATE_CHANGED', 409, 'The original Executor history store is not connected.')
      }
      const paths = payload.orphaned_artifact_paths
      if (!Array.isArray(paths) || paths.some((path) => typeof path !== 'string')) fail('DATABASE_CORRUPT', 503, 'Task purge returned invalid Artifact paths.')
      const files = await artifacts.remove(paths as readonly string[])
      deleted += files.deleted
      if (files.failed > 0) fail('ARTIFACT_DELETE_FAILED', 503, 'Some Artifact files could not be removed.')
      for (const [workspaceId, callIds] of calls) await target.deleteCallHistory(workspaceId, callIds)
      store.completePurge(projectId, entry.id)
    } catch (error) {
      failures.push({
        cleanup_id: entry.id ?? null,
        cause: typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string' ? error.code : 'CLEANUP_FAILED'
      })
    }
  }
  if (failures.length > 0) fail('PURGE_INCOMPLETE', 503, 'Logical deletion is committed; some cleanup remains pending. Retry the maintenance command.', {
    ...failures[0], failures, deleted
  })
  return { deleted, failed: 0 }
}

function byWorkspace(value: Json | undefined): ReadonlyMap<string, readonly string[]> {
  const grouped = new Map<string, string[]>()
  if (!Array.isArray(value)) return grouped
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue
    const record = entry as Readonly<Record<string, Json>>
    if (typeof record.workspace_id !== 'string' || typeof record.call_id !== 'string') continue
    let list = grouped.get(record.workspace_id)
    if (list === undefined) {
      list = []
      grouped.set(record.workspace_id, list)
    }
    list.push(record.call_id)
  }
  return grouped
}
