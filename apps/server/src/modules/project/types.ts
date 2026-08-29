// Shared type for the full set of per-project runtime components. Moved
// here (out of apps/lens/src/launch.ts) so both the bootstrap entrypoint and
// the ProjectRuntimeManager (which now builds one of these per project,
// not once per process) can reference the same shape.
import type { AgentRuntime } from '../agent/runtime.js'
import type { CapabilityRegistry } from '../capability/registry.js'
import type { LspClientPool } from '../capability/lsp-client.js'
import type { DirectCallRuntime } from '../execution/direct-call-runtime.js'
import type { MaintenanceController } from '../maintenance/controller.js'
import type { LensStore } from '../store/store.js'
import type { ExecutorClient } from '../executor/client.js'

export interface BuiltComponents {
  readonly maintenance: MaintenanceController
  readonly store: LensStore
  readonly registry: CapabilityRegistry
  readonly directCalls: DirectCallRuntime
  readonly agentRuntime: AgentRuntime
  readonly lspPool: LspClientPool
  readonly executor: ExecutorClient
  readonly projectId: string
  readonly artifactsDir: string
  readonly refreshWorkspaceSkills: (workspacePaths: readonly string[]) => void
}
