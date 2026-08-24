// Request-scoped "which workspace is this request operating on" context.
// Populated once per request in the onRequest hook (server.ts), read by the
// `dependencies.store`/`registry`/`directCalls`/`agentRuntime`/`maintenance`/
// `lspPool` getters passed into createServer() — every existing route
// handler already accesses these through `dependencies.<field>` rather than
// destructuring them once, so turning those fields into getters backed by
// this AsyncLocalStorage means no individual route handler body needs to
// change to become workspace-aware.
//
// `enterWith` (not `run`) is used because Fastify's hook model doesn't give
// us one synchronous callback that wraps "the rest of this request" — this
// is exactly the case AsyncLocalStorage#enterWith is designed for.
import { AsyncLocalStorage } from 'node:async_hooks'
import type { BuiltComponents } from './types.js'

export const workspaceComponentsContext = new AsyncLocalStorage<BuiltComponents>()

export function currentWorkspaceComponents(): BuiltComponents {
  const components = workspaceComponentsContext.getStore()
  if (components === undefined) {
    throw new Error('No Workspace context is active for this request.')
  }
  return components
}
