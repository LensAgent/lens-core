// Thin per-workspace wrapper around the shared, process-wide EventBus. Tags
// every publish() call with this workspace's id (for SSE filtering — see
// EventBus.publish()'s second argument) without requiring any change to the
// dozens of existing `this.events.publish(...)` call sites inside
// store.ts/runtime.ts/maintenance/controller.ts — those modules are handed
// one of these instead of the raw EventBus, and don't know the difference
// since only `publish`/`updateCommittedRevision` (the only two EventBus
// methods they call) are exposed here.
import type { EventBus } from '../events/event-bus.js'
import type { RuntimeEventPublication } from '../../../../../packages/contracts/src/index.js'

export class WorkspaceScopedEventBus {
  constructor(private readonly bus: EventBus, private readonly workspaceId: string) {}

  updateCommittedRevision(revision: bigint): void {
    this.bus.updateCommittedRevision(revision)
  }

  publish(publication: RuntimeEventPublication): void {
    this.bus.publish(publication, this.workspaceId)
  }
}
