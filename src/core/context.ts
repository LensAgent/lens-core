import type { Document } from '../store/store.js'

/** Full history remains stored; only the latest checkpoint and live tail are active. */
export function activeContextItems(items: readonly Document[]): readonly Document[] {
  const visible = items.filter((item) => item.visible === true)
  const checkpoint = visible.findLast((item) => item.kind === 'compaction' && item.locked !== true)
  return visible.filter((item) => item.kind === 'compaction' ? item === checkpoint
    : item.locked !== true || (item.role === 'system' && item.kind === 'message'))
}
