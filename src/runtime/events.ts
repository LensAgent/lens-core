import { EventEmitter } from 'node:events'
import { id, now } from '../core/codec.js'
import type { ChangedEntity, ChangeSet, Json, RuntimeEvent } from '../core/domain.js'

interface Subscriber {
  readonly id: string
  readonly clientId: string
  readonly projectId: string
  readonly queue: RuntimeEvent[]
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
    for (const subscriber of this.#subscribers.values()) {
      if (subscriber.projectId === projectId && !subscriber.closed) this.#enqueue(subscriber, event)
    }
  }

  subscribe(clientId: string, projectId: string): Subscription {
    const subscriber: Subscriber = {
      id: id('subscription'),
      clientId,
      projectId,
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

  close(): void {
    for (const subscriber of this.#subscribers.values()) this.#close(subscriber)
    this.#lifecycle.removeAllListeners()
  }

  async #next(subscriber: Subscriber, signal: AbortSignal): Promise<RuntimeEvent | null> {
    while (!subscriber.closed) {
      const event = subscriber.queue.shift()
      if (event !== undefined) {
        subscriber.bytes -= bytes(event)
        if (subscriber.closeAfterDrain && subscriber.queue.length === 0) this.#close(subscriber)
        return event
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

  #enqueue(subscriber: Subscriber, event: RuntimeEvent): void {
    const eventBytes = bytes(event)
    if (subscriber.queue.length >= this.#limits.maxBufferedEvents || subscriber.bytes + eventBytes > this.#limits.maxBufferedBytes) {
      const overflow: RuntimeEvent = {
        ...event,
        id: id('event'),
        type: 'snapshot.required',
        payload: { reason: 'buffer_overflow' }
      }
      subscriber.queue.splice(0, subscriber.queue.length, overflow)
      subscriber.bytes = bytes(overflow)
      subscriber.closeAfterDrain = true
    } else {
      subscriber.queue.push(event)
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
