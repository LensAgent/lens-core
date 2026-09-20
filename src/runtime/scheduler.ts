import { claimsConflict, type ResourceClaim } from './capabilities.js'

interface Lease {
  readonly callId: string
  readonly adapterId: string
  readonly stepId: string | null
  readonly claims: readonly ResourceClaim[]
  readonly controller: AbortController
}

export interface SchedulerLimits {
  readonly instanceMax: number
  readonly perStepMax: number
  readonly perAdapterMax: number
}

export class Scheduler {
  readonly #leases = new Map<string, Lease>()
  readonly #waiters = new Set<() => void>()
  #limits: SchedulerLimits
  #closed = false

  constructor(limits: SchedulerLimits) {
    this.#limits = limits
  }

  updateLimits(limits: SchedulerLimits): void {
    this.#limits = limits
    this.#wake()
  }

  async acquire(callId: string, adapterId: string, stepId: string | null, claims: readonly ResourceClaim[], start: () => void, signal?: AbortSignal): Promise<AbortSignal> {
    while (!this.#closed) {
      signal?.throwIfAborted()
      const controller = this.#tryAcquire(callId, adapterId, stepId, claims)
      if (controller !== null) {
        try {
          start()
        } catch (error) {
          this.#leases.delete(callId)
          this.#wake()
          throw error
        }
        signal?.addEventListener('abort', () => controller.abort(signal.reason), { once: true })
        return controller.signal
      }
      await new Promise<void>((resolve) => {
        const wake = (): void => {
          signal?.removeEventListener('abort', wake)
          this.#waiters.delete(wake)
          resolve()
        }
        this.#waiters.add(wake)
        signal?.addEventListener('abort', wake, { once: true })
      })
      if (signal?.aborted === true) throw signal.reason
    }
    throw new Error('Scheduler is closed.')
  }

  release(callId: string): void {
    if (!this.#leases.delete(callId)) return
    this.#wake()
  }

  cancel(callId: string): boolean {
    const lease = this.#leases.get(callId)
    if (lease === undefined) return false
    lease.controller.abort(new Error('Call cancelled.'))
    return true
  }

  close(): void {
    this.#closed = true
    for (const lease of this.#leases.values()) lease.controller.abort(new Error('Scheduler closed.'))
    this.#wake()
  }

  #tryAcquire(callId: string, adapterId: string, stepId: string | null, claims: readonly ResourceClaim[]): AbortController | null {
    if (this.#leases.has(callId) || this.#leases.size >= this.#limits.instanceMax) return null
    let adapterCount = 0
    let stepCount = 0
    for (const lease of this.#leases.values()) {
      if (lease.adapterId === adapterId) adapterCount += 1
      if (stepId !== null && lease.stepId === stepId) stepCount += 1
      if (claimsConflict(lease.claims, claims)) return null
    }
    if (adapterCount >= this.#limits.perAdapterMax || stepCount >= this.#limits.perStepMax) return null
    const controller = new AbortController()
    this.#leases.set(callId, { callId, adapterId, stepId, claims, controller })
    return controller
  }

  #wake(): void {
    for (const wake of this.#waiters) wake()
    this.#waiters.clear()
  }
}
