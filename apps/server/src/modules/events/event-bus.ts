import { createId, now } from '../../shared/codec.js'
import type {
  RuntimeEvent,
  RuntimeEventPublication
} from '../../../../../packages/contracts/src/index.js'
import { Mutex } from '../../shared/mutex.js'

export interface RuntimeDigests {
  readonly configDigest: string
  readonly pairDigest: string
  readonly runtimeContractDigest: string
}

export interface RuntimeMetadataSnapshot {
  readonly metadataRevision: string
  readonly digests: RuntimeDigests
}

export interface EventSubscription {
  readonly id: string
  next(signal?: AbortSignal): Promise<RuntimeEvent | null>
  close(): void
}

interface Subscriber {
  readonly id: string
  readonly clientId: string | null
  // If set, only publications tagged with this same projectId (via
  // publish()'s second argument) are delivered to this subscriber; untagged
  // publications (heartbeats, config/pair reload notices, subscription.ready)
  // are always delivered regardless of this filter, since they're
  // process-wide rather than about any one Project's activity.
  readonly projectId: string | null
  sequence: number
  readonly queue: RuntimeEvent[]
  readonly waiters: Array<(event: RuntimeEvent | null) => void>
  closed: boolean
  bufferedBytes: number
}

export interface EventPublisher {
  updateCommittedRevision(revision: bigint, projectId?: string): void
  publish(publication: RuntimeEventPublication, projectId?: string): void
}

export class EventBus implements EventPublisher {
  readonly instanceEpoch = createId('epoch')
  readonly #mutex = new Mutex()
  readonly #subscribers = new Map<string, Subscriber>()
  // Project state and metadata are kept separately because the EventBus is
  // shared while the active Capability contract is Project-specific.
  readonly #stateRevisionByProject = new Map<string, bigint>()
  #globalStateRevision = 0n
  #metadataRevision = 0n
  #digests: RuntimeDigests
  readonly #digestsByProject = new Map<string, RuntimeDigests>()
  #heartbeat: NodeJS.Timeout | undefined

  constructor(
    digests: RuntimeDigests,
    readonly limits: {
      readonly heartbeatIntervalMs: number
      readonly maxBufferedEvents: number
      readonly maxBufferedBytes: number
    }
  ) {
    this.#digests = digests
  }

  get metadataRevision(): string {
    return String(this.#metadataRevision)
  }

  get digests(): RuntimeDigests {
    return this.#digests
  }

  digestsFor(projectId?: string): RuntimeDigests {
    return projectId === undefined ? this.#digests : this.#digestsByProject.get(projectId) ?? this.#digests
  }

  start(): void {
    this.#heartbeat = setInterval(() => {
      this.publish({
        kind: 'runtime.notice',
        code: 'heartbeat',
        config_digest: this.#digests.configDigest,
        pair_digest: this.#digests.pairDigest,
        runtime_contract_digest: this.#digests.runtimeContractDigest,
        occurred_at: now()
      })
    }, this.limits.heartbeatIntervalMs)
    this.#heartbeat.unref()
  }

  stop(): void {
    if (this.#heartbeat !== undefined) clearInterval(this.#heartbeat)
    for (const subscriber of this.#subscribers.values()) this.#closeSubscriber(subscriber)
    this.#subscribers.clear()
  }

  updateCommittedRevision(revision: bigint, projectId?: string): void {
    if (projectId !== undefined) this.#stateRevisionByProject.set(projectId, revision)
    this.#globalStateRevision = revision
  }

  #stateRevisionFor(projectId: string | null): bigint {
    if (projectId === null) return this.#globalStateRevision
    return this.#stateRevisionByProject.get(projectId) ?? this.#globalStateRevision
  }

  async updateMetadata(digests: RuntimeDigests, projectId?: string): Promise<void> {
    await this.#mutex.runExclusive(() => {
      this.#metadataRevision += 1n
      const frozen = Object.freeze({ ...digests })
      if (projectId === undefined) this.#digests = frozen
      else this.#digestsByProject.set(projectId, frozen)
    })
  }

  async withMetadataSnapshot<T>(
    reader: (snapshot: RuntimeMetadataSnapshot) => Promise<T> | T,
    projectId?: string
  ): Promise<T> {
    return this.#mutex.runExclusive(() => reader({
      metadataRevision: String(this.#metadataRevision),
      digests: { ...this.digestsFor(projectId) }
    }))
  }

  async subscribe(clientId?: string, projectId?: string): Promise<EventSubscription> {
    return this.#mutex.runExclusive(() => {
      const id = createId('subscription')
      const subscriber: Subscriber = {
        id,
        clientId: clientId ?? null,
        projectId: projectId ?? null,
        sequence: 0,
        queue: [],
        waiters: [],
        closed: false,
        bufferedBytes: 0
      }
      this.#subscribers.set(id, subscriber)
      const digests = this.digestsFor(subscriber.projectId ?? undefined)
      this.#enqueue(subscriber, {
        kind: 'runtime.notice',
        code: 'subscription.ready',
        config_digest: digests.configDigest,
        pair_digest: digests.pairDigest,
        runtime_contract_digest: digests.runtimeContractDigest,
        occurred_at: now()
      })
      return {
        id,
        next: async (signal?: AbortSignal) => this.#next(subscriber, signal),
        close: () => {
          this.#subscribers.delete(id)
          this.#closeSubscriber(subscriber)
        }
      }
    })
  }

  closeClient(clientId: string): void {
    for (const subscriber of this.#subscribers.values()) {
      if (subscriber.clientId !== clientId) continue
      this.#subscribers.delete(subscriber.id)
      this.#closeSubscriber(subscriber)
    }
  }

  // `projectId`, when provided, tags this publication as belonging to one
  // specific Project's activity — subscribers filtering on a *different*
  // projectId will not receive it. Omit it (as the heartbeat/notice
  // publishers already do) for process-wide events that every subscriber
  // should see regardless of which Project they're viewing.
  publish(publication: RuntimeEventPublication, projectId?: string): void {
    if (publication.kind === 'entity.changed') {
      const revision = BigInt(publication.state_revision)
      if (projectId !== undefined) this.#stateRevisionByProject.set(projectId, revision)
      this.#globalStateRevision = revision
    }
    for (const subscriber of this.#subscribers.values()) {
      if (subscriber.projectId !== null && projectId !== undefined && subscriber.projectId !== projectId) continue
      this.#enqueue(subscriber, publication)
    }
  }

  #enqueue(subscriber: Subscriber, publication: RuntimeEventPublication): void {
    if (subscriber.closed) return
    const digests = this.digestsFor(subscriber.projectId ?? undefined)
    const event: RuntimeEvent = {
      ...publication,
      ...(publication.kind === 'runtime.notice' ? {
        config_digest: digests.configDigest,
        pair_digest: digests.pairDigest,
        runtime_contract_digest: digests.runtimeContractDigest
      } : {}),
      instance_epoch: this.instanceEpoch,
      subscription_id: subscriber.id,
      sequence: ++subscriber.sequence,
      state_revision: publication.kind === 'entity.changed'
        ? publication.state_revision
        : String(this.#stateRevisionFor(subscriber.projectId)),
      metadata_revision: String(this.#metadataRevision)
    }
    const bytes = wireFrameBytes(event)
    if (subscriber.queue.length >= this.limits.maxBufferedEvents
      || subscriber.bufferedBytes + bytes > this.limits.maxBufferedBytes) {
      this.#subscribers.delete(subscriber.id)
      const finalEvent: RuntimeEvent = {
        kind: 'runtime.notice',
        code: 'snapshot_required',
        config_digest: digests.configDigest,
        pair_digest: digests.pairDigest,
        runtime_contract_digest: digests.runtimeContractDigest,
        occurred_at: now(),
        instance_epoch: this.instanceEpoch,
        subscription_id: subscriber.id,
        sequence: ++subscriber.sequence,
        state_revision: String(this.#stateRevisionFor(subscriber.projectId)),
        metadata_revision: String(this.#metadataRevision)
      }
      subscriber.queue.splice(0)
      subscriber.bufferedBytes = 0
      const finalBytes = wireFrameBytes(finalEvent)
      const waiter = subscriber.waiters.shift()
      if (waiter !== undefined) waiter(finalEvent)
      else {
        subscriber.queue.push(finalEvent)
        subscriber.bufferedBytes = finalBytes
      }
      subscriber.closed = true
      for (const pending of subscriber.waiters.splice(0)) pending(null)
      return
    }
    const waiter = subscriber.waiters.shift()
    if (waiter !== undefined) waiter(event)
    else {
      subscriber.queue.push(event)
      subscriber.bufferedBytes += bytes
    }
  }

  async #next(subscriber: Subscriber, signal?: AbortSignal): Promise<RuntimeEvent | null> {
    const event = subscriber.queue.shift()
    if (event !== undefined) {
      subscriber.bufferedBytes -= wireFrameBytes(event)
      return event
    }
    if (subscriber.closed) return null
    return new Promise<RuntimeEvent | null>((resolve) => {
      const onAbort = (): void => {
        const index = subscriber.waiters.indexOf(resolve)
        if (index >= 0) subscriber.waiters.splice(index, 1)
        resolve(null)
      }
      if (signal?.aborted === true) return onAbort()
      signal?.addEventListener('abort', onAbort, { once: true })
      subscriber.waiters.push((value) => {
        signal?.removeEventListener('abort', onAbort)
        resolve(value)
      })
    })
  }

  #closeSubscriber(subscriber: Subscriber): void {
    subscriber.closed = true
    for (const waiter of subscriber.waiters.splice(0)) waiter(null)
  }
}

function wireFrameBytes(event: RuntimeEvent): number {
  const payload = JSON.stringify(event)
  return Buffer.byteLength(
    `id: ${event.instance_epoch}:${event.subscription_id}:${event.sequence}\nevent: ${event.kind}\ndata: ${payload}\n\n`,
    'utf8'
  )
}
