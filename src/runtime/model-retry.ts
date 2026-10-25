import { APICallError } from 'ai'
import { setTimeout as delay } from 'node:timers/promises'
import { LensError } from '../core/domain.js'

const maximumWaitMs = 60_000

/** One sampling/compaction operation; configured candidate counts still bound all requests. */
export class ModelRetryBudget {
  readonly #blocked = new Set<string>()
  readonly #failures = new Map<string, number>()
  readonly #delays = new Map<string, number>()
  readonly #emptySummaries = new Set<string>()
  #waitedMs = 0

  async enter(model: string, signal: AbortSignal): Promise<boolean> {
    signal.throwIfAborted()
    if (this.#blocked.has(model)) return false
    const wait = this.#delays.get(model) ?? 0
    this.#delays.delete(model)
    if (wait > maximumWaitMs - this.#waitedMs) {
      this.skip(model)
      return false
    }
    if (wait > 0) {
      this.#waitedMs += wait
      await delay(wait, undefined, { signal })
    }
    return true
  }

  skip(model: string): void { this.#blocked.add(model) }

  failed(model: string, error: unknown): void {
    const count = this.#failures.get(model) ?? 0
    this.#failures.set(model, count + 1)
    if (error instanceof LensError && error.code === 'COMPACTION_EMPTY') {
      if (this.#emptySummaries.has(model)) this.skip(model)
      else {
        this.#emptySummaries.add(model)
        this.#delays.set(model, 500)
      }
      return
    }
    if (error instanceof LensError && ['MODEL_RESPONSE_INCOMPLETE', 'COMPACTION_RESPONSE_INVALID'].includes(error.code)) {
      this.skip(model)
      return
    }
    // Unknown local/storage/audit failures must not become another paid request.
    if (!APICallError.isInstance(error)) throw error
    if (!error.isRetryable) { this.skip(model); return }
    const backoff = Math.floor(Math.min(8_000, 500 * 2 ** Math.min(count, 4)) * (0.5 + Math.random() / 2))
    this.#delays.set(model, Math.max(backoff, retryAfterMs(error.responseHeaders) ?? 0))
  }
}

/** Never shorten the server's requested wait, even when it exceeds our total budget. */
export function retryAfterMs(headers: Readonly<Record<string, string>> | undefined, now = Date.now()): number | null {
  const value = Object.entries(headers ?? {}).find(([name]) => name.toLowerCase() === 'retry-after')?.[1].trim()
  if (value === undefined) return null
  if (/^\d+(?:\.\d+)?$/u.test(value)) return Math.ceil(Number(value) * 1000)
  const date = Date.parse(value)
  return Number.isFinite(date) ? Math.max(0, date - now) : null
}
