import { fail, type Json } from '../core/domain.js'
import type { ExecutorClient } from '../adapters/executor.js'
import type { Document } from '../store/store.js'
import type { ArtifactStore } from './artifacts.js'

// The out-of-transaction half of a Task purge. Store#purgeTaskRows deletes the rows and reports what
// is left over: Artifact files on disk, and the Calls whose file history the Executor still holds
// (see docs/architecture/harness-level3/09-file-snapshot-storage-decision.md). Neither can happen
// inside the transaction, which does no file or network I/O.
//
// Errors propagate. The purge has already committed and those Call ids no longer exist in SQLite, so
// a failure here leaks Executor-side history permanently -- the Executor never expires history on
// its own. Surfacing that once is better than hiding it.
export async function applyPurge(purged: Document, artifacts: ArtifactStore, executor: ExecutorClient): Promise<{ readonly deleted: number; readonly failed: number }> {
  const paths = purged.orphaned_artifact_paths
  if (!Array.isArray(paths) || paths.some((entry) => typeof entry !== 'string')) fail('DATABASE_CORRUPT', 503, 'Task purge returned invalid Artifact paths.')
  const files = await artifacts.remove(paths as readonly string[])
  for (const [workspaceId, callIds] of byWorkspace(purged.purged_calls)) {
    await executor.deleteCallHistory(workspaceId, callIds)
  }
  return files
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
