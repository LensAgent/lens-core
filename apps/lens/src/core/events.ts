import { id, now } from './codec.js'
import type { ChangeSet } from './domain.js'

export interface RuntimeEvent {
  readonly id: string
  readonly projectId: string
  readonly revision: number
  readonly kind: 'changed' | 'notice'
  readonly payload: ChangeSet | Readonly<Record<string, string>>
  readonly occurredAt: string
}

interface Subscriber {
  readonly projectId: string
  readonly queue: RuntimeEvent[]
  readonly wake: () => void
  closed: boolean
}

export interface EventSubscription {
  next(signal: AbortSignal): Promise<RuntimeEvent | null>
  close(): void
}

export class EventBus {
  readonly #subscribers = new Set<Subscriber>()

  publish(change: ChangeSet): void {
    this.#publish({
      id: id('event'),
      projectId: change.projectId,
      revision: change.revision,
      kind: 'changed',
      payload: change,
      occurredAt: now()
    })
  }

  notice(projectId: string, revision: number, payload: Readonly<Record<string, string>>): void {
    this.#publish({ id: id('event'), projectId, revision, kind: 'notice', payload, occurredAt: now() })
  }

  subscribe(projectId: string): EventSubscription {
    let resolve: (() => void) | null = null
    const subscriber: Subscriber = {
      projectId,
      queue: [],
      wake: () => {
        resolve?.()
        resolve = null
      },
      closed: false
    }
    this.#subscribers.add(subscriber)
    return {
      next: async (signal) => {
        while (!subscriber.closed) {
          const event = subscriber.queue.shift()
          if (event !== undefined) return event
          if (signal.aborted) return null
          await new Promise<void>((done) => {
            const finish = (): void => {
              signal.removeEventListener('abort', finish)
              done()
            }
            resolve = finish
            signal.addEventListener('abort', finish, { once: true })
          })
          resolve = null
        }
        return null
      },
      close: () => {
        subscriber.closed = true
        this.#subscribers.delete(subscriber)
        subscriber.wake()
      }
    }
  }

  close(): void {
    for (const subscriber of this.#subscribers) {
      subscriber.closed = true
      subscriber.wake()
    }
    this.#subscribers.clear()
  }

  #publish(event: RuntimeEvent): void {
    for (const subscriber of this.#subscribers) {
      if (subscriber.projectId !== event.projectId || subscriber.closed) continue
      subscriber.queue.push(event)
      subscriber.wake()
    }
  }
}
