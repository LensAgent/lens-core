import type { Document } from '../store/store.js'

/** Full history remains stored; only the latest checkpoint and live tail are active. */
export function activeContextItems(items: readonly Document[]): readonly Document[] {
  const visible = items.filter((item) => item.visible === true)
  const checkpoint = visible.findLast((item) => item.kind === 'compaction' && item.locked !== true)
  const active = visible.filter((item) => item.kind === 'compaction' ? item === checkpoint
    : item.locked !== true || (item.role === 'system' && item.kind === 'message'))
  if (checkpoint === undefined) return active
  // Legacy checkpoints were appended after their live tail. Only the checkpoint
  // moves back to that boundary; every ordinary message keeps its relative order.
  const checkpointIndex = active.indexOf(checkpoint)
  const historyStart = active.findIndex((item) => !(item.kind === 'message' && item.role === 'system'))
  if (checkpointIndex > historyStart) {
    active.splice(checkpointIndex, 1)
    active.splice(historyStart, 0, checkpoint)
  }
  return active
}
