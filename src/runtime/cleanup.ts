import { fail, LensError, type Json } from '../core/domain.js'
import type { ExecutorClient } from '../adapters/executor.js'
type CleanupExecutor = Pick<ExecutorClient, 'health' | 'deleteCallHistory'>
import type { Document, Store } from '../store/store.js'
import type { ArtifactStore } from './artifacts.js'

// Store rejects a purge needing identity inside its transaction, so nothing is committed or
// published before this fallback. Running it again also rechecks ownership and revisions.
export async function commitPurge(executor: CleanupExecutor, purge: (stateId: string) => Document): Promise<Document> {
  try { return purge('') }
  catch (error) {
    if (!(error instanceof LensError) || error.code !== 'EXECUTOR_IDENTITY_REQUIRED') throw error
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

export async function applyPurge(projectId: string, store: Store, artifacts: ArtifactStore, executor: CleanupExecutor): Promise<{ readonly deleted: number; readonly failed: number }> {
  let deleted = 0
  for (const entry of store.pendingPurges(projectId)) {
    try {
      if (typeof entry.id !== 'string') fail('DATABASE_CORRUPT', 503, 'Cleanup identity is invalid.')
      const payload = entry.payload as Document
      const calls = byWorkspace(payload.purged_calls)
      if (calls.size > 0 && await executorStateId(executor) !== entry.executor_state_id) fail('EXECUTOR_STATE_CHANGED', 409, 'The original Executor history store is not connected.')
      const paths = payload.orphaned_artifact_paths
      if (!Array.isArray(paths) || paths.some((path) => typeof path !== 'string')) fail('DATABASE_CORRUPT', 503, 'Task purge returned invalid Artifact paths.')
      const files = await artifacts.remove(paths as readonly string[])
      deleted += files.deleted
      if (files.failed > 0) fail('ARTIFACT_DELETE_FAILED', 503, 'Some Artifact files could not be removed.')
      for (const [workspaceId, callIds] of calls) await executor.deleteCallHistory(workspaceId, callIds)
      store.completePurge(projectId, entry.id)
    } catch (error) {
      fail('PURGE_INCOMPLETE', 503, 'Logical deletion is committed; cleanup remains pending. Retry the maintenance command.', {
        cleanup_id: entry.id ?? null,
        cause: typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string' ? error.code : 'CLEANUP_FAILED'
      })
    }
  }
  return { deleted, failed: 0 }
}

function byWorkspace(value: Json | undefined): ReadonlyMap<string, readonly string[]> {
  const grouped = new Map<string, string[]>()
  if (!Array.isArray(value)) return grouped
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue
    const record = entry as Readonly<Record<string, Json>>
    if (typeof record.workspace_id !== 'string' || typeof record.call_id !== 'string') continue
    grouped.set(record.workspace_id, [...grouped.get(record.workspace_id) ?? [], record.call_id])
  }
  return grouped
}
