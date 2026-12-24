import { id, now } from '../core/codec.js'
import { fail, type ChangedEntity, type ChangeSet, type Json, type RuntimeEvent } from '../core/domain.js'

const MAX_TIMEOUT_MS = 2_147_483_647

interface QueuedEvent {
  readonly event: RuntimeEvent
  readonly bytes: number
}

interface Subscriber {
  readonly id: string
  readonly clientId: string
  readonly projectId: string
  readonly configReader: boolean
  readonly closeController: AbortController
  queue: (QueuedEvent | undefined)[]
  head: number
  length: number
  bytes: number
  wake: (() => void) | undefined
  closeAfterDrain: boolean
  closed: boolean
}

export interface EventLimits {
  readonly maxBufferedEvents: number
  readonly maxBufferedBytes: number
}

export interface Subscription {
  readonly id: string
  readonly signal: AbortSignal
  next(signal: AbortSignal): Promise<RuntimeEvent | null>
  close(): void
}

export class EventBus {
  readonly #subscribers = new Map<string, Subscriber>()
  readonly #byProject = new Map<string, Set<Subscriber>>()
  readonly #byClient = new Map<string, Set<Subscriber>>()
  readonly #waiters = new Map<string, Set<{ wake(): void; close(): void }>>()
  #closed = false
  #limits: EventLimits

  constructor(
    readonly instanceEpoch: string,
    limits: EventLimits,
    readonly metadataRevision: () => number
  ) {
    this.#limits = limits
  }

  updateLimits(limits: EventLimits): void {
    this.#limits = limits
  }

  publish(change: ChangeSet): void {
    for (const waiter of this.#waiters.get(change.projectId) ?? []) waiter.wake()
    this.emit(change.projectId, change.stateRevision, 'entity.changed', {
      changes: change.changes.map((entry) => wireChange(entry))
    })
  }

  emit(projectId: string, stateRevision: number, type: RuntimeEvent['type'], payload: Json): void {
    const subscribers = this.#byProject.get(projectId)
    if (subscribers === undefined || subscribers.size === 0) return
    const event: RuntimeEvent = {
      id: id('event'),
      projectId,
      stateRevision,
      metadataRevision: this.metadataRevision(),
      type,
      payload,
      occurredAt: now()
    }
    let size: number | undefined
    for (const subscriber of subscribers) {
      if (!subscriber.closed && (type !== 'config.changed' || subscriber.configReader)) {
        size ??= bytes(event)
        this.#enqueue(subscriber, event, size)
      }
    }
  }

  emitConfigChange(stateRevision: number, payload: Json): void {
    for (const [projectId, subscribers] of this.#byProject) {
      let hasReader = false
      for (const subscriber of subscribers) {
        if (subscriber.configReader) { hasReader = true; break }
      }
      if (hasReader) this.emit(projectId, stateRevision, 'config.changed', payload)
    }
  }

  subscribe(clientId: string, projectId: string, configReader = false): Subscription {
    if (this.#closed) fail('EVENTS_CLOSED', 503, 'The event service is closing.')
    const clientSubscribers = this.#byClient.get(clientId)
    if (this.#subscribers.size >= 256 || (clientSubscribers?.size ?? 0) >= 8) {
      fail('SUBSCRIPTION_LIMIT', 429, 'Too many open event subscriptions.')
    }
    const subscriber: Subscriber = {
      id: id('subscription'),
      clientId,
      projectId,
      configReader,
      closeController: new AbortController(),
      queue: [],
      head: 0,
      length: 0,
      bytes: 0,
      wake: undefined,
      closeAfterDrain: false,
      closed: false
    }
    this.#subscribers.set(subscriber.id, subscriber)
    let projectSet = this.#byProject.get(projectId)
    if (projectSet === undefined) {
      projectSet = new Set()
      this.#byProject.set(projectId, projectSet)
    }
    projectSet.add(subscriber)
    let clientSet = clientSubscribers
    if (clientSet === undefined) {
      clientSet = new Set()
      this.#byClient.set(clientId, clientSet)
    }
    clientSet.add(subscriber)
    return {
      id: subscriber.id,
      signal: subscriber.closeController.signal,
      next: (signal) => this.#next(subscriber, signal),
      close: () => this.#close(subscriber)
    }
  }

  revoke(clientId: string): void {
    const set = this.#byClient.get(clientId)
    if (set === undefined) return
    for (const subscriber of [...set]) this.#close(subscriber)
  }

  /** Internal committed-state notifications, independent of SSE buffers and client revocation. */
  onProjectChange(projectId: string, changed: () => void, closed: () => void = () => {}): () => void {
    if (this.#closed) throw new Error('Event bus closed.')
    const waiters = this.#waiters.get(projectId) ?? new Set<{ wake(): void; close(): void }>()
    this.#waiters.set(projectId, waiters)
    let active = true
    let queued = false
    const unsubscribe = (): void => {
      active = false
      waiters.delete(waiter)
      if (waiters.size === 0) this.#waiters.delete(projectId)
    }
    const waiter = {
      wake: (): void => {
        if (!active || queued) return
        queued = true
        queueMicrotask(() => {
          queued = false
          if (active) changed()
        })
      },
      close: (): void => { unsubscribe(); closed() }
    }
    waiters.add(waiter)
    return unsubscribe
  }

  /** Subscribe before reading committed state; undefined means the condition is still pending. */
  waitFor<T>(projectId: string | readonly string[], read: () => T | undefined, signal: AbortSignal, timeout?: { readonly ms: number; readonly error: Error }): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      signal.throwIfAborted()
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const cleanup = (): void => {
        settled = true
        clearTimeout(timer)
        signal.removeEventListener('abort', abort)
        unsubscribe()
      }
      const failWait = (error: unknown): void => {
        if (settled) return
        cleanup()
        // AbortSignal.reason is caller-owned and need not be an Error.
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
        reject(error)
      }
      const abort = (): void => failWait(signal.reason)
      const check = (): void => {
        if (settled) return
        try {
          signal.throwIfAborted()
          const value = read()
          if (value !== undefined) {
            cleanup()
            resolve(value)
          }
        } catch (error) {
          failWait(error)
        }
      }
      const subscriptions = (typeof projectId === 'string' ? [projectId] : [...new Set(projectId)])
        .map(project => this.onProjectChange(project, check, () => failWait(new Error('Event bus closed.'))))
      const unsubscribe = (): void => { for (const remove of subscriptions) remove() }
      signal.addEventListener('abort', abort, { once: true })
      if (timeout !== undefined) {
        timer = setTimeout(() => failWait(timeout.error), Math.min(Math.max(0, timeout.ms), MAX_TIMEOUT_MS))
        timer.unref()
      }
      check()
    })
  }

  close(): void {
    this.#closed = true
    for (const waiters of this.#waiters.values()) {
      for (const waiter of waiters) waiter.close()
    }
    for (const subscriber of [...this.#subscribers.values()]) this.#close(subscriber)
  }

  async #next(subscriber: Subscriber, signal: AbortSignal): Promise<RuntimeEvent | null> {
    while (!subscriber.closed) {
      if (subscriber.length > 0) {
        const entry = subscriber.queue[subscriber.head]
        subscriber.queue[subscriber.head] = undefined
        subscriber.head++
        subscriber.length--
        if (subscriber.length === 0) {
          subscriber.queue.length = 0
          subscriber.head = 0
        } else if (subscriber.head >= 64 && subscriber.head * 2 >= subscriber.queue.length) {
          subscriber.queue = subscriber.queue.slice(subscriber.head)
          subscriber.head = 0
        }
        if (entry !== undefined) {
          subscriber.bytes -= entry.bytes
          if (subscriber.closeAfterDrain && subscriber.length === 0) this.#close(subscriber, false)
          return entry.event
        }
      }
      if (signal.aborted) return null
      await new Promise<void>((resolve) => {
        const done = (): void => {
          signal.removeEventListener('abort', done)
          subscriber.wake = undefined
          resolve()
        }
        subscriber.wake = done
        signal.addEventListener('abort', done, { once: true })
      })
    }
    return null
  }

  #enqueue(subscriber: Subscriber, event: RuntimeEvent, eventBytes: number): void {
    if (subscriber.closeAfterDrain) return
    if (subscriber.length >= this.#limits.maxBufferedEvents || subscriber.bytes + eventBytes > this.#limits.maxBufferedBytes) {
      const overflow: RuntimeEvent = {
        ...event,
        id: id('event'),
        type: 'snapshot.required',
        payload: { reason: 'buffer_overflow' }
      }
      subscriber.bytes = bytes(overflow)
      subscriber.queue = [{ event: overflow, bytes: subscriber.bytes }]
      subscriber.head = 0
      subscriber.length = 1
      subscriber.closeAfterDrain = true
    } else {
      subscriber.queue.push({ event, bytes: eventBytes })
      subscriber.length++
      subscriber.bytes += eventBytes
    }
    subscriber.wake?.()
  }

  #close(subscriber: Subscriber, abort = true): void {
    if (subscriber.closed) {
      if (abort) subscriber.closeController.abort()
      return
    }
    subscriber.closed = true
    this.#subscribers.delete(subscriber.id)
    const projectSet = this.#byProject.get(subscriber.projectId)
    if (projectSet !== undefined) {
      projectSet.delete(subscriber)
      if (projectSet.size === 0) this.#byProject.delete(subscriber.projectId)
    }
    const clientSet = this.#byClient.get(subscriber.clientId)
    if (clientSet !== undefined) {
      clientSet.delete(subscriber)
      if (clientSet.size === 0) this.#byClient.delete(subscriber.clientId)
    }
    if (abort) subscriber.closeController.abort()
    subscriber.wake?.()
  }
}

const INTERNAL_CHANGE_KEYS: ReadonlySet<string> = new Set(['type', 'id'])

function wireChange(entry: ChangedEntity): Json {
  return Object.fromEntries(
    Object.entries(entry).filter(([key]) => !INTERNAL_CHANGE_KEYS.has(key))
  ) as Json
}

function bytes(event: RuntimeEvent): number {
  return Buffer.byteLength(JSON.stringify(event))
}
