import { fail, type CapabilityAdapter, type CapabilityDefinition, type CapabilityInvocation, type CapabilityOutput, type Json } from '../core/domain.js'
import type { ClaimContext, RegisteredCapability, ResourceClaim } from '../runtime/capabilities.js'
import { capabilityManifest } from '../runtime/manifests.js'
import type { Store } from '../store/store.js'
import { pathResource, type ExecutorClient } from './executor.js'

// Restores files changed by previous write_file/edit_file Calls. terminal_command_run/git_run are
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

  constructor(readonly store: Store, readonly executor: ExecutorClient) {}

  async execute(invocation: CapabilityInvocation): Promise<CapabilityOutput> {
    const input = object(invocation.arguments)
    const callIds = [...new Set(stringArray(input.call_ids))]
    if (callIds.length === 0) fail('CALL_ARGUMENTS_INVALID', 422, 'call_ids must not be empty.')
    // The Executor keys history by (workspace_id, call_id) and is only told this Call's Workspace,
    // so a target from another one would come back as absent history rather than as the mistake it
    // is. Resolving the ids here also confirms they are Calls in this Project at all.
    for (const callId of callIds) {
      const target = this.store.getCall(invocation.projectId, callId)
      if (target.workspace_id !== invocation.workspaceId) fail('CALL_ARGUMENTS_INVALID', 422, `Call ${callId} belongs to a different Workspace.`)
    }
    const response = object(await this.executor.call('revertCall', {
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
        content: { reverted_calls: [], conflicts },
        outcome: 'failed',
        errorCode: 'REVERT_CONFLICT'
      }
    }
    return { content: { reverted_calls: array(response.calls) } }
  }
}

export function revertCapabilities(store: Store, executor: ExecutorClient): readonly RegisteredCapability[] {
  const definition: CapabilityDefinition = {
    id: 'revert_call',
    title: 'Revert Call',
    description: 'Restore files to their state before one or more previous write_file or edit_file Calls. Refuses if a file no longer holds what that Call wrote, unless force is set. terminal_command_run and git_run changes cannot be reverted.',
    adapterId: 'revert',
    effect: 'workspace_write',
    loadMode: 'deferred',
    outputLimitBytes: 262144,
    defaultAssignment: 'none',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        call_ids: { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1 },
        force: { type: 'boolean' }
      },
      required: ['call_ids']
    }
  }
  return [{
    definition,
    adapter: new RevertAdapter(store, executor),
    manifest: capabilityManifest(definition),
    claims: (context) => revertClaims(store, context)
  }]
}

// The paths a revert will touch are already in Core's own Store: every target is a write_file or
// edit_file Call whose `path` argument is recorded in its input. So the claim can be narrowed to
// those paths without asking the Executor, which keeps claim computation synchronous -- Claim
// admission has to stay in the same critical section as the QUEUED -> EXECUTING CAS.
//
// The resource names come from the same helper the original write_file/edit_file Calls used, because
// a claim only detects a conflict if both sides spell the resource identically.
//
// Anything unexpected -- a target that is not a file Call, a missing path, a Call from another
// Workspace -- returns the global write claim instead of a narrower guess. A revert that claims too
// little would run concurrently with a write to the same file.
function revertClaims(store: Store, context: ClaimContext): readonly ResourceClaim[] {
  const global: readonly ResourceClaim[] = [{ resource: '*', mode: 'write' }]
  const input = record(context.arguments)
  if (input === undefined) return global
  const callIds = input.call_ids
  if (!Array.isArray(callIds) || callIds.length === 0) return global
  const resources = new Set<string>()
  for (const entry of callIds) {
    if (typeof entry !== 'string' || entry.length === 0) return global
    const call = store.getCall(context.projectId, entry)
    if (call.workspace_id !== context.workspaceId) return global
    if (call.capability_id !== 'write_file' && call.capability_id !== 'edit_file') return global
    // Prefer the path the Executor reported in the Result: that one is realpath-resolved, so a target
    // reached through a symlink, junction or alias yields the same resource name as any other spelling
    // of the same file. The request argument is only a fallback for a Call with no Result, and it is a
    // naive resolve that cannot see through links.
    const path = resultPath(call.result) ?? filePath(call.input)
    if (path === undefined) return global
    resources.add(pathResource(path, context.workspacePaths))
  }
  return [...resources].map((resource) => ({ resource, mode: 'write' as const }))
}

// The Executor's own resolved absolute path for the file it wrote, as returned in the Result.
function resultPath(value: Json | undefined): string | undefined {
  const path = record(record(value)?.content)?.relative_path
  return typeof path === 'string' && path.length > 0 ? path : undefined
}

// Mirrors CallRuntime's originalArguments: a Call that went through policy review or user input has
// its arguments nested under `arguments`.
function filePath(value: Json | undefined): string | undefined {
  const outer = record(value)
  if (outer === undefined) return undefined
  const inner = record('arguments' in outer && ('answer' in outer || 'prompt' in outer) ? outer.arguments : outer)
  const path = inner?.path
  return typeof path === 'string' && path.length > 0 ? path : undefined
}

function record(value: Json | undefined): Readonly<Record<string, Json>> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  return value as Readonly<Record<string, Json>>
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
