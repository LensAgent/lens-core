import { basename } from 'node:path'
import { LensError, UserInputRequiredError, fail, type FileSnapshotOutput, type Json } from '../core/domain.js'
import type { Document, FileSnapshotEntry, Store } from '../store/store.js'
import type { ArtifactStore } from './artifacts.js'
import type { CapabilityRegistry } from './capabilities.js'
import type { Scheduler } from './scheduler.js'
import { McpElicitationError } from '../adapters/mcp.js'
import type { EventBus } from './events.js'
import { normalizeOutput } from './results.js'

export class CallRuntime {
  readonly #running = new Map<string, Promise<void>>()
  readonly #controllers = new Map<string, AbortController>()

  constructor(
    readonly store: Store,
    readonly registry: CapabilityRegistry,
    readonly scheduler: Scheduler,
    readonly artifacts: ArtifactStore,
    readonly events: EventBus
  ) {}

  dispatch(projectId: string, callId: string, parentSignal?: AbortSignal): void {
    if (this.#running.has(callId)) return
    const controller = new AbortController()
    parentSignal?.addEventListener('abort', () => controller.abort(parentSignal.reason), { once: true })
    this.#controllers.set(callId, controller)
    const running = this.#execute(projectId, callId, controller.signal)
      .finally(() => {
        this.#running.delete(callId)
        this.#controllers.delete(callId)
      })
    this.#running.set(callId, running)
  }

  cancel(projectId: string, callId: string, expectedRevision?: number): { readonly call: Document; readonly result: Document | null } {
    const decision = this.store.decideCall(projectId, callId, 'cancel', expectedRevision)
    this.#controllers.get(callId)?.abort(new Error('Call cancelled.'))
    this.scheduler.cancel(callId)
    return decision
  }

  async waitAll(projectId: string, callIds: readonly string[], signal: AbortSignal): Promise<readonly Document[]> {
    while (!signal.aborted) {
      const calls = callIds.map((callId) => this.store.getCall(projectId, callId))
      if (calls.every((call) => call.state === 'TERMINAL')) return calls
      await new Promise<void>((resolve) => setTimeout(resolve, 25))
    }
    throw signal.reason
  }

  async close(): Promise<void> {
    for (const controller of this.#controllers.values()) controller.abort(new Error('Call runtime closed.'))
    await Promise.allSettled(this.#running.values())
  }

  async #execute(projectId: string, callId: string, signal: AbortSignal): Promise<void> {
    let call = this.store.getCall(projectId, callId)
    if (call.state !== 'QUEUED') return
    let acquired = false
    try {
      const capabilityId = string(call.capability_id)
      const definition = this.registry.get(capabilityId)
      const workspace = this.store.getWorkspace(projectId, string(call.workspace_id))
      const workspacePaths = strings(workspace.paths)
      const argumentsValue = jsonValue(call.input)
      const validationArguments = originalArguments(argumentsValue)
      const claims = this.registry.claims(capabilityId, validationArguments, workspacePaths)
      const executionSignal = await this.scheduler.acquire(
        callId,
        definition.adapterId,
        optionalString(call.step_id) ?? null,
        claims,
        () => { call = this.store.startCall(projectId, callId) },
        signal
      )
      acquired = true
      const output = await this.registry.execute({
        callId,
        projectId,
        agentId: optionalString(call.agent_id) ?? null,
        capabilityId,
        arguments: capabilityId === 'ask_user' || capabilityId.startsWith('mcp:') ? argumentsValue : validationArguments,
        workspacePaths,
        ...(call.policy === 'full_access' ? { fullAccess: true } : {}),
        signal: executionSignal
      }, validationArguments)
      const normalized = normalizeOutput(output, definition.outputLimitBytes)
      const artifactIds = await this.artifacts.save(projectId, normalized.artifacts)
      const fileSnapshots = await this.#fileSnapshotEntries(projectId, output.fileSnapshots ?? [])
      if (this.store.getCall(projectId, callId).state === 'RUNNING') {
        const outcome = output.outcome ?? 'success'
        this.store.completeCall(projectId, callId, outcome, normalized.content, outcome === 'failed' ? output.errorCode ?? 'CAPABILITY_FAILED' : null, null, artifactIds, normalized.truncated, fileSnapshots)
      }
    } catch (error) {
      let current = this.store.getCall(projectId, callId)
      if (current.state === 'QUEUED') current = this.store.startCall(projectId, callId)
      if (current.state === 'RUNNING' && (error instanceof McpElicitationError || error instanceof UserInputRequiredError)) {
        current = this.store.waitCall(projectId, callId, error.prompt)
        this.events.emit(projectId, this.store.stateRevision(), 'attention.required', { code: 'CALL_WAITING_USER', entity_type: 'call', entity_id: callId, agent_id: current.agent_id ?? null })
      } else if (current.state === 'RUNNING') {
        const cancelled = signal.aborted
        this.store.completeCall(
          projectId,
          callId,
          cancelled ? 'cancelled' : 'failed',
          {},
          cancelled ? 'CALL_CANCELLED' : errorCode(error),
          error instanceof Error ? error.message : String(error)
        )
      }
    } finally {
      if (acquired) this.scheduler.release(callId)
    }
  }

  // Stores the pre-Call file state captured by write_file/edit_file for a future revert
  // (terminal_command_run/git_run are not tracked -- see
  // docs/architecture/harness-level3/09-file-snapshot-storage-decision.md). Snapshot bytes (a
  // runtime/textdiff.ts patch, not the raw file content -- see FileSnapshotOutput) go through the
  // same content-addressed, gzip-on-disk Artifact store as oversized Result content, but are
  // linked from call_file_snapshots, not result_artifacts: they must stay out of the model-visible
  // Result and its Artifact list.
  //
  // Only the Artifact bytes are written here. The rows that reference them are inserted by
  // completeCall, inside the transaction that makes the Call TERMINAL: writing the file change and
  // being able to revert it must become visible together, or a crash in between would leave a
  // successful Call whose change is on disk and permanently unrevertable, with nothing recorded to
  // detect that from. Artifact bytes are safe to write early -- an unreferenced Artifact is
  // recoverable garbage, a missing snapshot row is not.
  async #fileSnapshotEntries(projectId: string, snapshots: readonly FileSnapshotOutput[]): Promise<readonly FileSnapshotEntry[]> {
    if (snapshots.length === 0) return []
    const withContent = snapshots.filter((snapshot) => snapshot.existedBefore)
    const artifactIds = await this.artifacts.save(projectId, withContent.map((snapshot) => ({
      name: basename(snapshot.relativePath) || 'file',
      mediaType: 'application/x-lens-file-patch',
      bytes: Buffer.from(snapshot.patch ?? '', 'utf8')
    })))
    let index = 0
    return snapshots.map((snapshot) => {
      if (!snapshot.existedBefore) return { relativePath: snapshot.relativePath, existedBefore: false }
      const artifactId = artifactIds[index++]
      if (artifactId === undefined) fail('DATABASE_CORRUPT', 503, 'A file snapshot artifact is missing.')
      return { relativePath: snapshot.relativePath, existedBefore: true, artifactId }
    })
  }
}

function errorCode(error: unknown): string {
  if (error instanceof LensError) return error.code
  if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string') return error.code
  return 'CAPABILITY_FAILED'
}

function string(value: Json | undefined): string {
  if (typeof value !== 'string') fail('DATABASE_CORRUPT', 503, 'A Call field is invalid.')
  return value
}

function optionalString(value: Json | undefined): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function strings(value: Json | undefined): readonly string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) fail('DATABASE_CORRUPT', 503, 'Workspace paths are invalid.')
  return value as readonly string[]
}

function jsonValue(value: Json | undefined): Json {
  if (value === undefined) fail('DATABASE_CORRUPT', 503, 'Call input is missing.')
  return value
}

function originalArguments(value: Json): Json {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return value
  return 'arguments' in value && ('answer' in value || 'prompt' in value) ? value.arguments : value
}
