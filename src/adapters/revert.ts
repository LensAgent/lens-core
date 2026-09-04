import { fail, type CapabilityAdapter, type CapabilityDefinition, type CapabilityInvocation, type CapabilityOutput, type Json } from '../core/domain.js'
import type { RegisteredCapability, ResourceClaim } from '../runtime/capabilities.js'
import { capabilityManifest } from '../runtime/manifests.js'
import type { ArtifactStore } from '../runtime/artifacts.js'
import { applyReversePatch } from '../runtime/textdiff.js'
import type { Document, Store } from '../store/store.js'
import type { ExecutorClient } from './executor.js'

// Reverts file changes recorded by write_file/edit_file (see ExecutorClient.writeResult/
// editResult and CallRuntime#fileSnapshotEntries). terminal_command_run/git_run are not tracked
// -- see docs/architecture/harness-level3/09-file-snapshot-storage-decision.md. Registered as a
// model-visible Capability rather than a maintenance-only Route: an Agent decides when undoing
// its own previous edits is the right move, the same way it decides to make them.
export class RevertAdapter implements CapabilityAdapter {
  readonly id = 'revert'

  constructor(readonly store: Store, readonly artifacts: ArtifactStore, readonly executor: ExecutorClient) {}

  async execute(invocation: CapabilityInvocation): Promise<CapabilityOutput> {
    const input = object(invocation.arguments)
    const callIds = [...new Set(stringArray(input.call_ids))]
    if (callIds.length === 0) fail('CALL_ARGUMENTS_INVALID', 422, 'call_ids must not be empty.')
    const fullAccess = invocation.fullAccess === true
    const calls = callIds.map((callId) => this.store.getCall(invocation.projectId, callId))
    // Reverted newest-to-oldest: if several Calls touched the same path, the oldest Call's
    // "before" state naturally ends up as the final write, which is the correct undo order.
    // created_at alone cannot establish that order -- it has millisecond resolution and every Call
    // parsed out of one ModelAttempt is created in a tight loop, so ties are normal, and a tie
    // silently falls back to the order the model happened to list call_ids in. call_ordinal breaks
    // ties in LLM Tool choice order, which for Calls contending over one path is also their
    // dispatch order (same-resource write claims serialize, and partitions run in generation
    // order). Direct Calls have no call_ordinal and sort last within a millisecond: deterministic,
    // but still a guess -- see section 6 of the storage decision doc for the content hash that
    // turns a wrong guess into a refusal instead of a corrupt file.
    const ordered = [...calls].sort((left, right) => {
      const byTime = string(right.created_at).localeCompare(string(left.created_at))
      return byTime !== 0 ? byTime : callOrdinal(right) - callOrdinal(left)
    })
    const revertedCalls: Json[] = []
    for (const call of ordered) {
      const callId = string(call.id)
      const workspace = this.store.getWorkspace(invocation.projectId, string(call.workspace_id))
      const workspacePaths = strings(workspace.paths)
      const snapshots = this.store.getCallFileSnapshots(invocation.projectId, callId)
      const files: Json[] = []
      for (const snapshot of snapshots) {
        if (invocation.signal.aborted) throw invocation.signal.reason
        files.push(await this.#revertOne(invocation.projectId, workspacePaths, fullAccess, snapshot, invocation.signal))
      }
      revertedCalls.push({ call_id: callId, files })
    }
    return { content: { reverted_calls: revertedCalls } }
  }

  async #revertOne(projectId: string, workspacePaths: readonly string[], fullAccess: boolean, snapshot: Document, signal: AbortSignal): Promise<Json> {
    const relativePath = string(snapshot.relative_path)
    if (snapshot.existed_before !== true) {
      // Unconditional: nothing recorded here can tell whether the path still holds what the Call
      // created. See section 6 of the storage decision doc for the hash that would gate this.
      await this.executor.call('deleteFile', { workspace_paths: workspacePaths, path: relativePath, full_access: fullAccess }, 30000, signal)
      return { relative_path: relativePath, action: 'deleted' }
    }
    const artifactId = optionalString(snapshot.artifact_id)
    if (artifactId === undefined) fail('DATABASE_CORRUPT', 503, 'A file snapshot is missing its Artifact.')
    const artifact = this.store.getArtifact(projectId, artifactId)
    const patch = (await this.artifacts.read(artifact)).toString('utf8')
    // The patch reconstructs the pre-Call content from the content the Call left behind (see
    // runtime/textdiff.ts), so read the file as it is now: when several of the requested Calls
    // touched the same path, that chains correctly across the newest-to-oldest loop in execute().
    // Reading current content is NOT a defence against edits made outside those Calls -- the patch
    // is positional, so content that has diverged from what this Call wrote gets patched blindly.
    // Detecting that needs a recorded content hash, which does not exist yet: see section 6 of
    // docs/architecture/harness-level3/09-file-snapshot-storage-decision.md.
    const common = { workspace_paths: workspacePaths, path: relativePath, full_access: fullAccess }
    const currentResponse = object(await this.executor.call('readFile', common, 30000, signal))
    // readFile silently truncates past its internal byte cap; applying the patch to a truncated
    // read would corrupt the file, so refuse rather than guess.
    if (currentResponse.truncated === true) fail('WORKER_OUTPUT_TRUNCATED', 503, `${relativePath} is too large to revert safely.`)
    const restored = applyReversePatch(patch, string(currentResponse.content))
    await this.executor.call('writeFile', { ...common, content: restored }, 30000, signal)
    return { relative_path: relativePath, action: 'restored' }
  }
}

export function revertCapabilities(store: Store, artifacts: ArtifactStore, executor: ExecutorClient): readonly RegisteredCapability[] {
  const adapter = new RevertAdapter(store, artifacts, executor)
  const definition: CapabilityDefinition = {
    id: 'revert_call',
    title: 'Revert Call',
    description: 'Restore files to their state before one or more previous write_file or edit_file Calls. Applied newest-to-oldest. terminal_command_run and git_run changes cannot be reverted.',
    adapterId: adapter.id,
    effect: 'workspace_write',
    loadMode: 'deferred',
    outputLimitBytes: 262144,
    defaultAssignment: 'none',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        call_ids: { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1 }
      },
      required: ['call_ids']
    }
  }
  return [{
    definition,
    adapter,
    manifest: capabilityManifest(definition),
    claims: (): readonly ResourceClaim[] => [{ resource: '*', mode: 'write' }]
  }]
}

function object(value: Json): Readonly<Record<string, unknown>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail('INVALID_INPUT', 400, 'Revert input must be an object.')
  return value as Readonly<Record<string, unknown>>
}

function string(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) fail('INVALID_INPUT', 400, 'A required string is missing.')
  return value
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function callOrdinal(call: Document): number {
  return typeof call.call_ordinal === 'number' ? call.call_ordinal : -1
}

function stringArray(value: unknown): readonly string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string' || entry.length === 0)) fail('INVALID_INPUT', 400, 'call_ids must be a string array.')
  return value as readonly string[]
}

function strings(value: Json | undefined): readonly string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) fail('DATABASE_CORRUPT', 503, 'Workspace paths are invalid.')
  return value as readonly string[]
}
