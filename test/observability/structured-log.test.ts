import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EventBus } from '../../apps/server/src/modules/events/event-bus.js'
import { StructuredLogRecorder } from '../../apps/server/src/modules/observability/structured-log.js'
import { openDatabase } from '../../apps/server/src/modules/store/database.js'
import { LensStore } from '../../apps/server/src/modules/store/store.js'

const temporary: string[] = []

afterEach(async () => {
  await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

describe('StructuredLogRecorder', () => {
  it('keeps immutable allowlisted records and drops prompt, body, credentials, and Worker environment fields', () => {
    const logs = new StructuredLogRecorder(2)
    const record = logs.write({
      level: 'info',
      class: 'operation',
      event: 'test.completed',
      component: 'test',
      callId: 'call:1',
      prompt: 'must not be logged',
      body: 'must not be logged',
      authorization: 'Bearer secret',
      env: { API_KEY: 'secret' }
    } as never)

    expect(record).toMatchObject({ event: 'test.completed', component: 'test', callId: 'call:1' })
    expect(record).not.toHaveProperty('prompt')
    expect(record).not.toHaveProperty('body')
    expect(record).not.toHaveProperty('authorization')
    expect(record).not.toHaveProperty('env')
    expect(Object.isFrozen(record)).toBe(true)

    logs.write({ level: 'info', class: 'diagnostic', event: 'test.second', component: 'test' })
    logs.write({ level: 'warn', class: 'diagnostic', event: 'test.third', component: 'test' })
    expect(logs.records().map((item) => item.event)).toEqual(['test.second', 'test.third'])
    expect(Object.isFrozen(logs.records())).toBe(true)
  })

  it('isolates asynchronous sink failures from the caller', async () => {
    const logs = new StructuredLogRecorder()
    logs.subscribe(() => Promise.reject(new Error('Injected sink failure.')))

    expect(() => logs.write({
      level: 'error', class: 'diagnostic', event: 'sink.failure', component: 'test'
    })).not.toThrow()
    await new Promise<void>((resolveWait) => setImmediate(resolveWait))

    expect(logs.droppedSinkWrites).toBe(1)
    expect(logs.records()).toHaveLength(1)
  })

  it('records a Store transaction only after the committed state revision advances', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lens-structured-log-'))
    temporary.push(root)
    const logs = new StructuredLogRecorder()
    const events = new EventBus({
      configDigest: 'sha256:test',
      pairDigest: 'sha256:test',
      runtimeContractDigest: 'sha256:test'
    }, { heartbeatIntervalMs: 15000, maxBufferedEvents: 100, maxBufferedBytes: 65536 })
    const store = new LensStore(
      openDatabase(resolve('.'), join(root, 'lens.db')),
      events,
      undefined,
      logs
    )
    try {
      await store.createTask('logged transaction')
      expect(logs.records()).toEqual(expect.arrayContaining([
        expect.objectContaining({
          event: 'store.transaction.committed',
          component: 'store',
          stateRevision: store.stateRevision,
          changeCount: 1
        })
      ]))
    } finally {
      store.close()
    }
  })
})
