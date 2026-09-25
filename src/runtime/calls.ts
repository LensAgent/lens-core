import { LensError, UserInputRequiredError, fail, type Json } from '../core/domain.js'
import type { Document, Store } from '../store/store.js'
import type { ArtifactStore } from './artifacts.js'
import type { CapabilityRegistry } from './capabilities.js'
import type { Scheduler } from './scheduler.js'
import { McpElicitationError } from '../adapters/mcp.js'
import type { EventBus } from './events.js'
import { storeOutput } from './results.js'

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
    const abort = (): void => controller.abort(parentSignal?.reason)
    if (parentSignal?.aborted === true) abort()
    else parentSignal?.addEventListener('abort', abort, { once: true })
    this.#controllers.set(callId, controller)
    const running = this.#execute(projectId, callId, controller.signal)
      .finally(() => {
        parentSignal?.removeEventListener('abort', abort)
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
    return this.events.waitFor(projectId, () => {
      const calls = callIds.map((callId) => this.store.getCall(projectId, callId))
      return calls.every((call) => call.state === 'TERMINAL') ? calls : undefined
    }, signal)
  }

  async close(projectId?: string): Promise<void> {
    if (projectId !== undefined) this.store.interruptProjectCalls(projectId)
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
      // Every Workspace in the Project, the Call's own first. A Project is one working set: an
      // Agent bound to one folder can still read and search the others, which is what makes a Skill
      // in one Workspace able to act on data in another.
      const workspacePaths = this.store.projectWorkspacePaths(projectId, string(call.workspace_id))
      const argumentsValue = jsonValue(call.input)
      const validationArguments = originalArguments(argumentsValue)
      const claims = this.registry.claims(capabilityId, { projectId, workspaceId: string(call.workspace_id), workspacePaths, arguments: validationArguments })
      let executionSignal = signal
      signal.throwIfAborted()
      if (capabilityId === 'programmatic_tool_run' || capabilityId === 'subagent_wait') {
        // Coordinators must not occupy a tool lease while waiting for other work.
        call = this.store.startCall(projectId, callId)
      } else {
        executionSignal = await this.scheduler.acquire(callId, definition.adapterId, optionalString(call.step_id) ?? null,
          claims, () => { call = this.store.startCall(projectId, callId) }, signal)
        acquired = true
      }
      const output = await this.registry.execute({
        callId,
        projectId,
        agentId: optionalString(call.agent_id) ?? null,
        capabilityId,
        arguments: capabilityId === 'ask_user' || capabilityId.startsWith('mcp:') ? argumentsValue : validationArguments,
        workspacePaths,
        workspaceId: string(call.workspace_id),
        ...(call.policy === 'full_access' ? { fullAccess: true } : {}),
        signal: executionSignal
      }, validationArguments)
      if (signal.aborted) {
        this.store.interruptCall(projectId, callId, 'CALL_CANCELLED', 'The Call was stopped and will not be resumed.')
        return
      }
      if (this.store.getCall(projectId, callId).state !== 'RUNNING') return
      // Local program calls return their raw content to the program, not a Context preview.
      const normalized = call.source === 'program' || capabilityId === 'programmatic_tool_run'
        ? (output.artifacts?.length ?? 0) + (output.artifactReferences?.length ?? 0) > 0
          ? await storeOutput(projectId, output, this.artifacts, false)
          : { content: output.content, artifacts: [], truncated: false }
        : await storeOutput(projectId, output, this.artifacts)
      if (this.store.getCall(projectId, callId).state === 'RUNNING') {
        const outcome = output.outcome ?? 'success'
        this.store.completeCall(projectId, callId, outcome, normalized.content, outcome === 'failed' ? output.errorCode ?? 'CAPABILITY_FAILED' : null, null, normalized.artifacts, normalized.truncated, output.capture ?? 'unknown', 'full')
      }
    } catch (error) {
      let current = this.store.getCall(projectId, callId)
      if (current.state === 'QUEUED' && !signal.aborted) current = this.store.startCall(projectId, callId)
      if (signal.aborted) {
        this.store.interruptCall(projectId, callId, 'CALL_CANCELLED', 'The Call was stopped and will not be resumed.')
      } else if (current.state === 'RUNNING' && (error instanceof McpElicitationError || error instanceof UserInputRequiredError)) {
        current = this.store.waitCall(projectId, callId, error.prompt)
        this.events.emit(projectId, this.store.stateRevision(), 'attention.required', { code: 'CALL_WAITING_USER', entity_type: 'call', entity_id: callId, agent_id: current.agent_id ?? null })
      } else if (current.state === 'RUNNING') {
        this.store.completeCall(
          projectId,
          callId,
          'failed',
          current.capability_id === 'programmatic_tool_run' ? { error_code: errorCode(error), error_message: error instanceof Error ? error.message : String(error) } : {},
          errorCode(error),
          error instanceof Error ? error.message : String(error)
        )
      }
    } finally {
      if (acquired) this.scheduler.release(callId)
    }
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

function jsonValue(value: Json | undefined): Json {
  if (value === undefined) fail('DATABASE_CORRUPT', 503, 'Call input is missing.')
  return value
}

function originalArguments(value: Json): Json {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return value
  return 'arguments' in value && ('answer' in value || 'prompt' in value) ? value.arguments : value
}
