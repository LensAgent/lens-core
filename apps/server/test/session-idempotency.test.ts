import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { isLensError } from '../../../packages/contracts/src/index.js'
import { validateIdempotencyKey } from '../src/http/server.js'
import { openDatabase } from '../src/modules/store/database.js'
import { LensStore, type FrontendIngress } from '../src/modules/store/store.js'
import { createEventBus } from './store-test-helpers.js'

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.()
})

function sessionInput(taskId: string, frontendReplay: FrontendIngress) {
  return {
    taskId,
    name: 'Retryable Session',
    initialMessage: 'Opening request',
    defaults: {
      model: 'test/model',
      modelReasoningEffort: 'medium',
      policyPreset: 'default'
    },
    definitions: [],
    frontendReplay
  }
}

void describe('SES-02 idempotency', () => {
  void it('replays one atomic Session creation and rejects key reuse with different content', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'lens-session-idempotency-'))
    const databasePath = join(directory, 'lens.db')
    let store = new LensStore(openDatabase(resolve('.'), databasePath), createEventBus())
    cleanups.push(() => {
      store.close()
      rmSync(directory, { recursive: true, force: true })
    })
    const task = await store.createTask('Test Task', 'project:default')
    const ingress: FrontendIngress = {
      clientId: 'browser:test',
      route: '/api/v1/tasks/:task_id/sessions',
      requestId: 'session:test:1',
      requestDigest: 'digest:one'
    }

    let admissionChecks = 0
    const first = await store.createSessionFromFrontend({
      ...sessionInput(String(task.task_id), ingress),
      beforeCreate: () => { admissionChecks += 1 }
    })
    assert.equal(first.replayed, false)
    assert.equal(store.database.prepare('SELECT count(*) FROM sessions').pluck().get(), 1)
    assert.equal(store.database.prepare('SELECT count(*) FROM agents').pluck().get(), 1)
    assert.equal(store.database.prepare('SELECT count(*) FROM messages').pluck().get(), 1)
    assert.equal(store.database.prepare('SELECT count(*) FROM pending_messages').pluck().get(), 1)
    assert.equal(store.database.prepare('SELECT count(*) FROM runs').pluck().get(), 1)
    assert.equal(store.database.prepare('SELECT count(*) FROM frontend_ingress_requests').pluck().get(), 1)

    const replay = await store.createSessionFromFrontend({
      ...sessionInput(String(task.task_id), ingress),
      beforeCreate: () => { throw new Error('A replay must not repeat admission checks.') }
    })
    assert.equal(replay.replayed, true)
    assert.equal(admissionChecks, 1)
    assert.deepEqual(replay.response, first.response)
    assert.equal(store.database.prepare('SELECT count(*) FROM sessions').pluck().get(), 1)

    await assert.rejects(
      store.createSessionFromFrontend(sessionInput(String(task.task_id), {
        ...ingress,
        requestDigest: 'digest:two'
      })),
      (error: unknown) => isLensError(error)
        && error.code === 'SESSION_REQUEST_KEY_CONFLICT'
        && error.httpStatus === 409
    )

    const concurrentTask = await store.createTask('Concurrent Task', 'project:default')
    const concurrentIngress: FrontendIngress = {
      ...ingress,
      requestId: 'session:test:concurrent',
      requestDigest: 'digest:concurrent'
    }
    const concurrentResults = await Promise.all([
      store.createSessionFromFrontend(sessionInput(String(concurrentTask.task_id), concurrentIngress)),
      store.createSessionFromFrontend(sessionInput(String(concurrentTask.task_id), concurrentIngress))
    ])
    assert.deepEqual(concurrentResults.map(({ replayed }) => replayed).sort(), [false, true])
    assert.deepEqual(concurrentResults[0].response, concurrentResults[1].response)
    assert.equal(store.database.prepare('SELECT count(*) FROM sessions').pluck().get(), 2)

    store.close()
    store = new LensStore(openDatabase(resolve('.'), databasePath), createEventBus())
    const reopenedReplay = await store.createSessionFromFrontend(sessionInput(String(task.task_id), ingress))
    assert.equal(reopenedReplay.replayed, true)
    assert.deepEqual(reopenedReplay.response, first.response)
    assert.equal(store.database.prepare('SELECT count(*) FROM sessions').pluck().get(), 2)
  })

  void it('uses the Session-specific missing-key contract and the shared invalid-key contract', () => {
    assert.throws(
      () => validateIdempotencyKey(undefined, 'SESSION_REQUEST_KEY_REQUIRED'),
      (error: unknown) => isLensError(error)
        && error.code === 'SESSION_REQUEST_KEY_REQUIRED'
        && error.httpStatus === 428
    )
    assert.throws(
      () => validateIdempotencyKey('contains spaces', 'SESSION_REQUEST_KEY_REQUIRED'),
      (error: unknown) => isLensError(error)
        && error.code === 'IDEMPOTENCY_KEY_INVALID'
        && error.httpStatus === 400
    )
  })
})
