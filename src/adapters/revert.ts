import { revertOutput } from '../runtime/tool-outputs.js'
import { structuredOutput } from '../runtime/tool-schema.js'
import { revertInput } from '../runtime/tool-inputs.js'
import type { Static } from '../runtime/tool-schema.js'
import { fail, type CapabilityAdapter, type CapabilityDefinition, type CapabilityInvocation, type CapabilityOutput, type Json } from '../core/domain.js'
import type { RegisteredCapability } from '../runtime/capabilities.js'
import { capabilityManifest } from '../runtime/manifests.js'
import type { Store } from '../store/store.js'
import type { ExecutorClient } from './executor.js'
import { ExecutorRouter } from './executor-router.js'

// Restores files changed by previous edit_file/patch_file Calls. terminal_command_run is
// not tracked -- see docs/architecture/harness-level3/09-file-snapshot-storage-decision.md.
//
// The file history lives in the Executor, which is where the files are, so this adapter is a thin
// pass-through: Core decides which Calls may be reverted (Policy, Capability assignment, ownership
// of the Call ids) and the Executor decides what that means on disk. Core holds no file bytes, no
// object ids and no ordering logic -- the Executor orders by its own per-Workspace sequence and
// verifies every path still holds what the Call left behind before writing anything.
//
// Registered as a model-visible Capability rather than a maintenance-only Route: an Agent decides
// when undoing its own previous edits is the right move, the same way it decides to make them.
export class RevertAdapter implements CapabilityAdapter {
  readonly id = 'revert'

  constructor(readonly store: Store, readonly executor: ExecutorClient | ExecutorRouter) {}

  async execute(invocation: CapabilityInvocation): Promise<CapabilityOutput> {
    const input = invocation.arguments as Static<typeof revertInput>
    const callIds = [...new Set(stringArray(input.call_ids))]
    if (callIds.length === 0) fail('CALL_ARGUMENTS_INVALID', 422, 'call_ids must not be empty.')
    // The Executor keys history by (workspace_id, call_id) and is only told this Call's Workspace,
    // so a target from another one would come back as absent history rather than as the mistake it
    // is. Resolving the ids here also confirms they are Calls in this Project at all.
    for (const callId of callIds) {
      const target = this.store.getCall(invocation.projectId, callId)
      if (target.workspace_id !== invocation.workspaceId) fail('CALL_ARGUMENTS_INVALID', 422, `Call ${callId} belongs to a different Workspace.`)
    }
    const executor = this.executor instanceof ExecutorRouter ? this.executor.workspace(invocation.projectId, invocation.workspaceId) : this.executor
    const response = object(await executor.call('revertCall', {
      workspace_paths: invocation.workspacePaths,
      workspace_id: invocation.workspaceId,
      call_ids: callIds,
      // Reverting over content the recorded Call did not leave behind is refused by default. The
      // Agent has to ask for it, and the Result says which paths were affected either way.
      force: input.force === true,
      full_access: invocation.fullAccess === true,
      call_id: invocation.callId
    }, 120000, invocation.signal))
    const conflicts = array(response.conflicts)
    if (conflicts.length > 0) {
      return {
        contentFormat: 'structured',
        content: { structured_content: { reverted_calls: [], conflicts } },
        outcome: 'failed',
        errorCode: 'REVERT_CONFLICT'
      }
    }
    return structuredOutput({ reverted_calls: array(response.calls) })
  }
}

export function revertCapabilities(store: Store, executor: ExecutorClient | ExecutorRouter): readonly RegisteredCapability[] {
  const definition: CapabilityDefinition = {
    id: 'revert_call',
    title: 'Revert Call',
    description: 'Restore files to their state before one or more previous edit_file or patch_file Calls. Refuses if a file no longer holds what that Call wrote, unless force is set. terminal_command_run changes cannot be reverted.',
    adapterId: 'revert',
    effect: 'workspace_write',
    loadMode: 'deferred',
    outputLimitBytes: 262144,
    defaultAssignment: 'none',
    inputSchema: revertInput,
    outputSchema: revertOutput
  }
  return [{
    definition,
    adapter: new RevertAdapter(store, executor),
    manifest: capabilityManifest(definition),
    claims: () => [{ resource: '*', mode: 'write' }]
  }]
}

function object(value: Json): Readonly<Record<string, unknown>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail('INVALID_INPUT', 400, 'Revert input must be an object.')
  return value as Readonly<Record<string, unknown>>
}

function array(value: unknown): readonly Json[] {
  return Array.isArray(value) ? value as readonly Json[] : []
}

function stringArray(value: unknown): readonly string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string' || entry.length === 0)) fail('INVALID_INPUT', 400, 'call_ids must be a string array.')
  return value as readonly string[]
}
