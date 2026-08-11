import { describe, expect, it } from 'vitest'
import { EventBus } from '../../apps/server/src/modules/events/event-bus.js'

describe('EventBus subscriptions', () => {
  it('assigns ready as sequence 1 independently for every subscriber', async () => {
    const bus = new EventBus({ configDigest: 'c', pairDigest: 'p', runtimeContractDigest: 'r' }, {
      heartbeatIntervalMs: 15000, maxBufferedEvents: 100, maxBufferedBytes: 65536
    })
    const first = await bus.subscribe()
    const second = await bus.subscribe()
    const firstReady = await first.next()
    const secondReady = await second.next()
    expect(firstReady).toMatchObject({ sequence: 1, code: 'subscription.ready' })
    expect(secondReady).toMatchObject({ sequence: 1, code: 'subscription.ready' })
    expect(firstReady?.subscription_id).not.toBe(secondReady?.subscription_id)
    first.close()
    second.close()
  })

  it('exposes the same metadata revision and digests used by ready events', async () => {
    const bus = new EventBus({ configDigest: 'c', pairDigest: 'p', runtimeContractDigest: 'r' }, {
      heartbeatIntervalMs: 15000, maxBufferedEvents: 100, maxBufferedBytes: 65536
    })
    await bus.updateMetadata({ configDigest: 'c2', pairDigest: 'p2', runtimeContractDigest: 'r2' })
    const subscription = await bus.subscribe()
    const ready = await subscription.next()
    expect(ready).toMatchObject({
      metadata_revision: bus.metadataRevision,
      config_digest: bus.digests.configDigest,
      pair_digest: bus.digests.pairDigest,
      runtime_contract_digest: bus.digests.runtimeContractDigest
    })
    subscription.close()
  })

  it('ends revoked clients and emits snapshot_required before an overflowed subscription closes', async () => {
    const bus = new EventBus({ configDigest: 'c', pairDigest: 'p', runtimeContractDigest: 'r' }, {
      heartbeatIntervalMs: 15000, maxBufferedEvents: 1, maxBufferedBytes: 65536
    })
    const revoked = await bus.subscribe('client:revoked')
    await revoked.next()
    bus.closeClient('client:revoked')
    expect(await revoked.next()).toBeNull()

    const slow = await bus.subscribe('client:slow')
    await slow.next()
    bus.publish({ kind: 'runtime.notice', code: 'one', occurred_at: new Date().toISOString() })
    bus.publish({ kind: 'runtime.notice', code: 'two', occurred_at: new Date().toISOString() })
    expect(await slow.next()).toMatchObject({ code: 'snapshot_required' })
    expect(await slow.next()).toBeNull()
  })

  it('counts buffered bytes as the full wire frame including id, event, data and newlines', async () => {
    const events = [
      { kind: 'runtime.notice', code: 'first', occurred_at: new Date().toISOString() },
      { kind: 'runtime.notice', code: 'second', occurred_at: new Date().toISOString() }
    ]
    const measured = new EventBus({ configDigest: 'c', pairDigest: 'p', runtimeContractDigest: 'r' }, {
      heartbeatIntervalMs: 15000, maxBufferedEvents: 100, maxBufferedBytes: 1_000_000
    })
    const measuredSubscription = await measured.subscribe()
    await measuredSubscription.next()
    for (const event of events) measured.publish(event as never)
    const first = await measuredSubscription.next()
    const second = await measuredSubscription.next()
    if (first === null || second === null) throw new TypeError('Expected both events.')
    const framed = (event: {
      readonly instance_epoch: string
      readonly subscription_id: string
      readonly sequence: number
      readonly kind: string
    }): string =>
      `id: ${event.instance_epoch}:${event.subscription_id}:${event.sequence}`
      + `\nevent: ${event.kind}\ndata: ${JSON.stringify(event)}\n\n`
    const framedFirst = Buffer.byteLength(framed(first), 'utf8')
    const jsonSecond = Buffer.byteLength(JSON.stringify(second), 'utf8')
    const jsonFirst = Buffer.byteLength(JSON.stringify(first), 'utf8')
    measuredSubscription.close()

    const tight = new EventBus({ configDigest: 'c', pairDigest: 'p', runtimeContractDigest: 'r' }, {
      heartbeatIntervalMs: 15000, maxBufferedEvents: 100,
      maxBufferedBytes: framedFirst + jsonSecond
    })
    const tightSubscription = await tight.subscribe()
    await tightSubscription.next()
    for (const event of events) tight.publish(event as never)
    expect(await tightSubscription.next()).toMatchObject({ code: 'snapshot_required' })
    expect(await tightSubscription.next()).toBeNull()
    tightSubscription.close()

    const naive = new EventBus({ configDigest: 'c', pairDigest: 'p', runtimeContractDigest: 'r' }, {
      heartbeatIntervalMs: 15000, maxBufferedEvents: 100,
      maxBufferedBytes: jsonFirst + jsonSecond
    })
    const naiveSubscription = await naive.subscribe()
    await naiveSubscription.next()
    for (const event of events) naive.publish(event as never)
    expect(await naiveSubscription.next()).toMatchObject({ code: 'snapshot_required' })
    expect(await naiveSubscription.next()).toBeNull()
    naiveSubscription.close()
  })
})
