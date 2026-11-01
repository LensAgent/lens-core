import { LensError } from '../core/domain.js'
import type { ConfigRuntime } from '../config/runtime.js'
import type { Store } from '../store/store.js'
import type { Observability } from './observability.js'
import type { ProjectRuntimes } from './projects.js'

export class IdleCompactionScheduler {
  readonly #controller = new AbortController()
  #timer: NodeJS.Timeout | undefined
  #running: Promise<void> | undefined
  #cursor = ''

  constructor(readonly store: Store, readonly config: ConfigRuntime, readonly runtimes: ProjectRuntimes, readonly observability: Observability) {}

  start(): void {
    if (this.#timer !== undefined || this.#controller.signal.aborted) return
    this.#timer = setInterval(() => this.tick(), 60_000)
    this.#timer.unref()
  }

  tick(): void {
    if (this.#running !== undefined || this.#controller.signal.aborted || this.config.current.config.compaction?.idle?.enabled !== true) return
    const running = this.#scan().catch((error: unknown) => {
      if (!this.#controller.signal.aborted) this.observability.record('maintenance', 'idle_compaction', 'failed', 0, { error_code: errorCode(error) })
    }).finally(() => { if (this.#running === running) this.#running = undefined })
    this.#running = running
  }

  async close(): Promise<void> {
    if (this.#timer !== undefined) clearInterval(this.#timer)
    this.#timer = undefined
    this.#controller.abort(new LensError('IDLE_COMPACTION_STOPPED', 409, 'Idle Compaction stopped.'))
    await this.#running
  }

  async #scan(): Promise<void> {
    const setting = this.config.current.config.compaction?.idle
    if (setting?.enabled !== true) return
    const before = new Date(Date.now() - (setting.idleMs ?? 600_000)).toISOString()
    const candidates = this.store.idleCompactionCandidates(before, this.#cursor, 32)
    if (candidates.length === 0) { this.#cursor = ''; return }
    for (const candidate of candidates) {
      if (this.#controller.signal.aborted || this.config.current.config.compaction?.idle?.enabled !== true) return
      this.#cursor = candidate.agentId
      const idle = this.config.current.config.compaction.idle
      const currentBefore = new Date(Date.now() - (idle.idleMs ?? 600_000)).toISOString()
      try {
        const signal = AbortSignal.any([this.#controller.signal, AbortSignal.timeout(300_000)])
        await this.runtimes.get(candidate.projectId).agents.compactIdle(candidate.projectId, candidate.agentId,
          candidate.settingsRevision, currentBefore, signal, candidate.authorization)
      } catch (error) {
        this.#controller.signal.throwIfAborted()
        const failure = errorCode(error)
        if (failure === 'IDLE_COMPACTION_STALE' || failure === 'PROJECT_NOT_FOUND' || failure === 'AGENT_NOT_FOUND') continue
        if (['AUTHORIZATION_REVOKED', 'PERMISSION_DENIED', 'AUTHORITY_REQUIRED'].includes(failure)) {
          this.store.rejectIdleCompactionAuthority(candidate.projectId, candidate.agentId, candidate.settingsRevision, failure)
        } else {
          this.store.failIdleCompactionBeforeDispatch(candidate.projectId, candidate.agentId, candidate.settingsRevision, failure)
        }
        this.observability.record('maintenance', 'idle_compaction', 'failed', 0, { error_code: failure })
      }
    }
    if (candidates.length < 32) this.#cursor = ''
  }
}

function errorCode(error: unknown): string {
  return error instanceof LensError ? error.code : 'IDLE_COMPACTION_FAILED'
}
