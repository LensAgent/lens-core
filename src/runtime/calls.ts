import { LensError, UserInputRequiredError, fail, type Json } from '../core/domain.js'
import type { Document, Store } from '../store/store.js'
import type { ArtifactStore } from './artifacts.js'
import type { CapabilityRegistry } from './capabilities.js'
import type { Scheduler } from './scheduler.js'
import { McpElicitationError } from '../adapters/mcp.js'
import type { EventBus } from './events.js'
import { storeOutput } from './results.js'
import { digest, jsonRecord } from '../core/codec.js'
import { schemaFailureContent } from './tool-schema-errors.js'
import type { AccessPermission, AuthorityValidator, RunAuthority } from '../contracts/authorization.js'
import { ExecutorClient } from '../adapters/executor.js'
import { archiveTerminalOutput, archivedTerminal } from './terminal-history.js'
import type { TerminalRecord } from '../contracts/capability.js'

export class CallRuntime {
  readonly #running = new Map<string, Promise<void>>()
  readonly #archiving = new Map<string, Promise<void>>()
  readonly #afterArchive = new Map<string, { end: number; apply: () => Promise<void> }[]>()
  readonly #shutdown = new AbortController()
  readonly #controllers = new Map<string, AbortController>()
  #closed = false
  #failure: unknown

  constructor(
    readonly store: Store,
    readonly registry: CapabilityRegistry,
    readonly scheduler: Scheduler,
    readonly artifacts: ArtifactStore,
    readonly events: EventBus,
    readonly authorize?: AuthorityValidator
  ) {}

  dispatch(projectId: string, callId: string, parentSignal?: AbortSignal, review?: (signal: AbortSignal) => Promise<void>): void {
    if (this.#closed) fail('CALL_RUNTIME_CLOSED', 503, 'The Call runtime is closed.')
    if (this.#running.has(callId)) return
    const controller = new AbortController()
    const abort = (): void => {
      try {
        if (this.store.getCall(projectId, callId).delivery !== 'background') controller.abort(parentSignal?.reason)
      } catch {
        controller.abort(parentSignal?.reason)
      }
    }
    if (parentSignal?.aborted === true) abort()
    else parentSignal?.addEventListener('abort', abort, { once: true })
    this.#controllers.set(callId, controller)
    const running = this.#execute(projectId, callId, controller.signal, review)
      .catch((error: unknown) => {
        this.#closed = true
        this.#failure ??= error
        for (const active of this.#controllers.values()) active.abort(error)
        this.store.observability?.record('runtime', 'call_dispatch', 'failed', 0, { project_id: projectId, call_id: callId, error_code: errorCode(error) })
      })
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

  get archiving(): boolean { return this.#archiving.size > 0 }

  #recordTerminal(projectId: string, agentId: string, record: TerminalRecord): void {
    const id = record.launchCallId
    if (this.#archiving.has(id) || this.#closed) return
    const signal = this.#shutdown.signal
    const pending = archiveTerminalOutput(this.artifacts, projectId, agentId, record, signal, async offset => {
      const queue = this.#afterArchive.get(id)
      if (!queue) return
      for (const ack of [...queue]) {
        if (ack.end > offset) continue
        queue.splice(queue.indexOf(ack), 1)
        await ack.apply()
      }
    })
      .catch((error: unknown) => {
        if (signal.aborted) return
        this.events.emit(projectId, this.store.stateRevision(), 'runtime.notice', {
          code: 'TERMINAL_ARCHIVE_FAILED', agent_id: agentId, call_id: id, error_code: errorCode(error)
        })
      })
      .finally(() => { this.#archiving.delete(id); this.#afterArchive.delete(id) })
    this.#archiving.set(id, pending)
  }

  async close(projectId?: string): Promise<void> {
    this.#closed = true
    if (projectId !== undefined) {
      try { this.store.interruptProjectCalls(projectId) }
      catch (error) { this.#failure ??= error }
    }
    for (const controller of this.#controllers.values()) controller.abort(new Error('Call runtime closed.'))
    await Promise.allSettled(this.#running.values())
    this.#shutdown.abort()
    await Promise.allSettled(this.#archiving.values())
    if (this.#failure !== undefined) {
      throw this.#failure instanceof Error ? this.#failure : new Error('The Call runtime failed.', { cause: this.#failure })
    }
  }

  async #execute(projectId: string, callId: string, signal: AbortSignal, review?: (signal: AbortSignal) => Promise<void>): Promise<void> {
    let acquired = false
    let unsubscribeParent: (() => void) | undefined
    try {
      if (review) await review(signal)
      let call = this.store.getCall(projectId, callId)
      if (call.state !== 'QUEUED') return
      this.#authorizeCall(projectId, call)
      if (typeof call.parent_call_id === 'string') {
        const parentId = call.parent_call_id
        unsubscribeParent = this.events.onProjectChange(projectId, () => {
          try {
            if (this.store.getCall(projectId, parentId).state !== 'RUNNING' && this.store.getCall(projectId, callId).delivery !== 'background') {
              this.#controllers.get(callId)?.abort(new Error('The parent Call stopped.'))
            }
          } catch (error) { this.#controllers.get(callId)?.abort(error) }
        })
      }
      for (;;) {
        call = await this.events.waitFor(projectId, () => {
          const current = this.store.getCall(projectId, callId)
          if (current.state !== 'QUEUED') return current
          const admission = this.store.callAdmission(projectId, callId)
          this.#validateCall(projectId, current)
          return admission === 'blocked' ? undefined : current
        }, signal)
        if (call.state !== 'QUEUED') return
        const capabilityId = string(call.capability_id)
        const definition = this.registry.get(capabilityId)
        // Every Workspace in the Project, the Call's own first. A Project is one working set: an
        // Agent bound to one folder can still read and search the others, which is what makes a Skill
        // in one Workspace able to act on data in another.
        const workspacePaths = this.store.projectWorkspacePaths(projectId, string(call.workspace_id))
        const argumentsValue = jsonValue(call.input)
        const validationArguments = argumentsValue
        const continuation = call.continuation as { readonly prompt?: Json; readonly answer?: Json } | null | undefined
        const claims = this.registry.claims(capabilityId, { projectId, workspaceId: string(call.workspace_id), workspacePaths, arguments: validationArguments })
        let executionSignal = signal
        signal.throwIfAborted()
        const start = (): void => {
          call = this.store.startCall(projectId, callId, (current) => {
            signal.throwIfAborted()
            this.#validateCall(projectId, current)
            this.#authorizeCall(projectId, current)
          })
        }
        // A live command may itself hold the only available lease.
        const control = capabilityId === 'terminal_interact' || capabilityId === 'terminal_read'
        try {
          if (control || ['list_terminals', 'programmatic_tool_run', 'wait_agents', 'wait_tools', 'cancel_tool', 'get_tool_result', 'subagent_interrupt'].includes(capabilityId)) {
            // Coordinators must not occupy a tool lease while waiting for other work.
            start()
          } else {
            executionSignal = await this.scheduler.acquire(callId, definition.adapterId, optionalString(call.step_id) ?? null,
              claims, start, signal)
            acquired = true
          }
        } catch (error) {
          if (!signal.aborted && error instanceof LensError && error.code === 'CALL_BLOCKED') continue
          throw error
        }
        const authorization = this.#authorizeCall(projectId, call)
        const runId = typeof call.step_id === 'string' ? string(this.store.getStep(projectId, call.step_id).run_id) : undefined
        const archived = capabilityId === 'terminal_read'
          && typeof call.agent_id === 'string'
          && jsonObject(argumentsValue)
          && typeof argumentsValue.terminal_id === 'string'
          ? archivedTerminal(this.artifacts, projectId, call.agent_id, string(call.workspace_id), argumentsValue.terminal_id, authorization, this.authorize !== undefined)
          : undefined
        const execute = () => this.registry.execute({
          ...(typeof call.terminal_id === 'string' ? { terminalId: call.terminal_id } : {}),
          ...(archived ? { archivedTerminal: archived } : {}),
          callId,
          agentInitiated: call.source === 'llm' || call.source === 'program',
          ...(runId === undefined ? {} : { runId }),
          ...(authorization === undefined ? {} : { authorization }),
          ...(typeof call.agent_id === 'string' ? { taskId: string(this.store.getAgent(projectId, call.agent_id).task_id) } : {}),
          projectId,
          agentId: optionalString(call.agent_id) ?? null,
          capabilityId,
          arguments: argumentsValue,
          ...(continuation == null ? {} : { continuation }),
          workspacePaths,
          workspaceId: string(call.workspace_id),
          ...(call.policy === 'full_access' || ((capabilityId === 'list_terminals' || (control && (call.source === 'user' || capabilityId === 'terminal_read'))) && authorization?.permissions.includes('host.full_access'))
            ? { fullAccess: true } : {}),
          signal: executionSignal
        }, validationArguments)
        const output = await (authorization === undefined ? execute() : ExecutorClient.withAuthority(authorization, execute))
        if (signal.aborted) {
          this.store.interruptCall(projectId, callId, 'CALL_CANCELLED', 'The Call was stopped and will not be resumed.')
          return
        }
        if (this.store.getCall(projectId, callId).state !== 'RUNNING') return
        // All large bodies are archived. Programs consume the original data instead of a preview.
        const normalized = await storeOutput(projectId, output, this.artifacts, call.source !== 'program')
        if (this.store.getCall(projectId, callId).state === 'RUNNING') {
          const outcome = output.outcome ?? 'success'
          const content = normalized.content
          this.store.completeCall(projectId, callId, outcome, content, outcome === 'failed' ? output.errorCode ?? 'CAPABILITY_FAILED' : null, null, normalized.artifacts, normalized.truncated, output.capture ?? 'unknown', 'full')
          const acknowledge = output.acknowledgeTerminal
          if (acknowledge && jsonObject(content)) {
            const record = output.terminalRecords?.[0]
            const agentId = string(call.agent_id)
            const end = Number(content.next_offset)
            const apply = async () => {
              try {
                await acknowledge()
                // Exit may have raced with the read. The final manifest has its own cursor.
                if (record) this.store.markArchivedTerminalRead(projectId, agentId, record.launchCallId, Number(content.offset), end)
              } catch (error) {
                this.events.emit(projectId, this.store.stateRevision(), 'runtime.notice', {
                  code: 'TERMINAL_ACK_FAILED', call_id: callId, error_code: errorCode(error)
                })
              }
            }
            if (record && content.view === 'stream' && jsonRecord(argumentsValue)?.compact !== false) {
              const id = record.launchCallId
              const saved = jsonRecord(this.store.terminalArchiveTarget(projectId, agentId, id)?.archive)
              if (Number(saved?.total_bytes ?? 0) < end) {
                const queue = this.#afterArchive.get(id) ?? []
                queue.push({ end, apply })
                this.#afterArchive.set(id, queue)
              } else await apply()
            } else await apply()
          }
          for (const record of output.terminalRecords ?? []) this.#recordTerminal(projectId, string(call.agent_id), record)
        }
        return
      }
    } catch (error) {
      let current = this.store.getCall(projectId, callId)
      if (signal.aborted) {
        this.store.interruptCall(projectId, callId, 'CALL_CANCELLED', 'The Call was stopped and will not be resumed.')
      } else if (current.state === 'WAITING' && current.wait_reason === 'policy_review') {
        this.store.interruptCall(projectId, callId, errorCode(error), 'Review could not be completed.')
      } else if (current.state === 'QUEUED') {
        this.store.failQueuedCall(projectId, callId, errorCode(error), error instanceof Error ? error.message : String(error),
          schemaFailureContent(error) ?? (current.capability_id === 'programmatic_tool_run' || current.source === 'program'
            ? { error_code: errorCode(error), error_message: error instanceof Error ? error.message : String(error) } : {}))
      } else if (current.state === 'RUNNING' && (error instanceof McpElicitationError || error instanceof UserInputRequiredError)) {
        current = this.store.waitCall(projectId, callId, error.prompt)
        this.events.emit(projectId, this.store.stateRevision(), 'attention.required', { code: 'CALL_WAITING_USER', entity_type: 'call', entity_id: callId, agent_id: current.agent_id ?? null })
      } else if (current.state === 'RUNNING') {
        this.store.completeCall(
          projectId,
          callId,
          'failed',
          schemaFailureContent(error) ?? (current.capability_id === 'programmatic_tool_run' ? { error_code: errorCode(error), error_message: error instanceof Error ? error.message : String(error) } : {}),
          errorCode(error),
          error instanceof Error ? error.message : String(error)
        )
      }
    } finally {
      unsubscribeParent?.()
      if (acquired) this.scheduler.release(callId)
    }
  }

  #validateCall(projectId: string, call: Document): void {
    if (typeof call.attempt_id !== 'string' || typeof call.agent_id !== 'string') return
    const capabilityId = string(call.capability_id)
    const attempt = this.store.getAttempt(projectId, call.attempt_id)
    if (attempt.agent_id !== call.agent_id || attempt.step_id !== call.step_id) {
      fail('CALL_ATTEMPT_INVALID', 409, 'The Call does not belong to its model attempt.')
    }
    const capabilities = Array.isArray(attempt.capabilities) ? attempt.capabilities as readonly Json[] : []
    const frozen = capabilities.find(entry => jsonObject(entry) && entry.capability_id === capabilityId)
    if (frozen === undefined || !jsonObject(frozen)) {
      fail('CAPABILITY_NOT_LOADED', 403, 'The Capability is outside the frozen model attempt.')
    }
    if (digest(frozen.schema ?? null) !== this.registry.inputSchemaDigest(capabilityId)) {
      fail('CAPABILITY_MANIFEST_CHANGED', 409, 'The Capability input Schema changed after the model attempt.')
    }
    const assignment = this.store.getCapabilityAssignment(projectId, call.agent_id, capabilityId)
    if (assignment.loaded !== true) fail('CAPABILITY_NOT_LOADED', 403, 'The Capability is no longer loaded.')
    if (assignment.policy !== call.policy) fail('CALL_POLICY_CHANGED', 403, 'The Capability policy changed after the Call was authorized.')
    if (this.registry.effect(capabilityId, jsonValue(call.input)) !== call.effect) {
      fail('CAPABILITY_MANIFEST_CHANGED', 409, 'The Capability effect changed after the Call was authorized.')
    }
  }

  #authorizeCall(projectId: string, call: Document): RunAuthority | undefined {
    let authority = this.store.callAuthority(projectId, string(call.id))
    if (this.authorize === undefined) return authority
    if (authority === undefined) fail('AUTHORITY_REQUIRED', 403, 'This Call has no originating authorization. Submit it again from an authenticated client.')
    const capability = this.registry.get(string(call.capability_id))
    const permissions: AccessPermission[] = []
    if (typeof call.step_id === 'string') permissions.push('run.start')
    if (call.policy === 'full_access' && capability.id !== 'programmatic_tool_run') permissions.push('host.full_access')
    if (capability.id === 'subagent_interrupt') permissions.push('project.read', 'run.cancel')
    else if (['terminal_command_run', 'terminal_interact', 'terminal_read', 'list_terminals'].includes(capability.id)) permissions.push('process.execute')
    else if (capability.adapterId === 'executor') permissions.push(call.effect === 'read_only' ? 'file.read' : 'file.write')
    else if (capability.adapterId === 'web' || capability.adapterId.startsWith('mcp:')) permissions.push('network.use')
    else if (capability.id === 'programmatic_tool_run') permissions.push('run.start')
    else permissions.push(call.effect === 'read_only' ? 'project.read' : call.effect === 'external' ? 'network.use' : call.effect === 'full' ? 'host.full_access' : 'project.write')
    for (const permission of permissions) authority = this.authorize(authority, permission, projectId)
    return authority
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

function jsonObject(value: Json): value is Readonly<Record<string, Json>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
