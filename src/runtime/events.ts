import { EventEmitter } from 'node:events'
import { id, now } from '../core/codec.js'
import { fail, type ChangedEntity, type ChangeSet, type Json, type RuntimeEvent } from '../core/domain.js'

interface Subscriber {
  readonly id: string
  readonly clientId: string
  readonly projectId: string
  readonly configReader: boolean
  readonly queue: { event: RuntimeEvent; bytes: number }[]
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
  next(signal: AbortSignal): Promise<RuntimeEvent | null>
  close(): void
}

export class EventBus {
  readonly #subscribers = new Map<string, Subscriber>()
  readonly #lifecycle = new EventEmitter()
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
    // Drops the two internal aliases and forwards the rest of `ChangedEntityRef` whole. Listing the
    // fields to keep is what broke this twice: first it reprojected each entry down to `{ type, id }`
    // and discarded the `read_route` a subscriber needs, then the replacement enumerated six fields
    // and silently dropped the 07 §4.2 invalidation scope that was added later. A subscriber cannot
    // tell a field that was never derived from one that was derived and then omitted here, so the
    // omission is structural: only `type` and `id` are named, and they are the only ones internal.
    this.emit(change.projectId, change.stateRevision, 'entity.changed', {
      changes: change.changes.map((entry) => wireChange(entry))
    })
  }

  emit(projectId: string, stateRevision: number, type: RuntimeEvent['type'], payload: Json): void {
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
    for (const subscriber of this.#subscribers.values()) {
      if (subscriber.projectId === projectId && !subscriber.closed && (type !== 'config.changed' || subscriber.configReader)) {
        size ??= bytes(event)
        this.#enqueue(subscriber, event, size)
      }
    }
  }

  emitConfigChange(stateRevision: number, payload: Json): void {
    const projects = new Set([...this.#subscribers.values()].filter(subscriber => subscriber.configReader).map(subscriber => subscriber.projectId))
    for (const projectId of projects) this.emit(projectId, stateRevision, 'config.changed', payload)
  }

  subscribe(clientId: string, projectId: string, configReader = false): Subscription {
    if (this.#closed) fail('EVENTS_CLOSED', 503, 'The event service is closing.')
    if (this.#subscribers.size >= 256 || [...this.#subscribers.values()].filter(entry => entry.clientId === clientId).length >= 8) fail('SUBSCRIPTION_LIMIT', 429, 'Too many open event subscriptions.')
    const subscriber: Subscriber = {
      id: id('subscription'),
      clientId,
      projectId,
      configReader,
      queue: [],
      bytes: 0,
      wake: undefined,
      closeAfterDrain: false,
      closed: false
    }
    this.#subscribers.set(subscriber.id, subscriber)
    this.#lifecycle.emit('subscribed', subscriber.id)
    return {
      id: subscriber.id,
      next: (signal) => this.#next(subscriber, signal),
      close: () => this.#close(subscriber)
    }
  }

  revoke(clientId: string): void {
    for (const subscriber of this.#subscribers.values()) {
      if (subscriber.clientId === clientId) this.#close(subscriber)
    }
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
        // Coalesce commits and never run database reads inside the publisher.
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
      const fail = (error: unknown): void => {
        if (settled) return
        cleanup()
        // AbortSignal.reason is caller-owned and need not be an Error.
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
        reject(error)
      }
      const abort = (): void => fail(signal.reason)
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
          fail(error)
        }
      }
      const subscriptions = (typeof projectId === 'string' ? [projectId] : [...new Set(projectId)])
        .map(project => this.onProjectChange(project, check, () => fail(new Error('Event bus closed.'))))
      const unsubscribe = (): void => { for (const remove of subscriptions) remove() }
      signal.addEventListener('abort', abort, { once: true })
      if (timeout !== undefined) timer = setTimeout(() => fail(timeout.error), timeout.ms)
      check()
    })
  }

  close(): void {
    this.#closed = true
    for (const waiters of this.#waiters.values()) {
      for (const waiter of waiters) waiter.close()
    }
    for (const subscriber of this.#subscribers.values()) this.#close(subscriber)
    this.#lifecycle.removeAllListeners()
  }

  async #next(subscriber: Subscriber, signal: AbortSignal): Promise<RuntimeEvent | null> {
    while (!subscriber.closed) {
      const event = subscriber.queue.shift()
      if (event !== undefined) {
        subscriber.bytes -= event.bytes
        if (subscriber.closeAfterDrain && subscriber.queue.length === 0) this.#close(subscriber)
        return event.event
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
    if (subscriber.queue.length >= this.#limits.maxBufferedEvents || subscriber.bytes + eventBytes > this.#limits.maxBufferedBytes) {
      const overflow: RuntimeEvent = {
        ...event,
        id: id('event'),
        type: 'snapshot.required',
        payload: { reason: 'buffer_overflow' }
      }
      subscriber.bytes = bytes(overflow)
      subscriber.queue.splice(0, subscriber.queue.length, { event: overflow, bytes: subscriber.bytes })
      subscriber.closeAfterDrain = true
    } else {
      subscriber.queue.push({ event, bytes: eventBytes })
      subscriber.bytes += eventBytes
    }
    subscriber.wake?.()
  }

  #close(subscriber: Subscriber): void {
    if (subscriber.closed) return
    subscriber.closed = true
    this.#subscribers.delete(subscriber.id)
    subscriber.wake?.()
    this.#lifecycle.emit('closed', subscriber.id)
  }
}

/** The internal aliases `ChangedEntity` carries for the publisher's own use; 07 does not define them. */
const INTERNAL_CHANGE_KEYS: ReadonlySet<string> = new Set(['type', 'id'])

function wireChange(entry: ChangedEntity): Json {
  return Object.fromEntries(
    Object.entries(entry).filter(([key]) => !INTERNAL_CHANGE_KEYS.has(key))
  ) as Json
}

function bytes(event: RuntimeEvent): number {
  return Buffer.byteLength(JSON.stringify(event))
}
