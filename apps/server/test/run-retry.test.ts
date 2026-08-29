import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { isLensError } from '../../../packages/contracts/src/index.js'
import { createTaskAndSession, createTestStore } from './store-test-helpers.js'

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.()
})

void describe('failed Run retry', () => {
  void it('retries one latest model-stream failure with the original goal', async () => {
    const fixture = createTestStore(resolve('.'))
    cleanups.push(() => fixture.cleanup())
    const created = await createTaskAndSession(fixture.store, { initialMessage: 'Hello' })
    const agentId = String((created.agent as Readonly<Record<string, unknown>>).agent_id)
    const failedRunId = String((created.run as Readonly<Record<string, unknown>>).run_id)
    fixture.store.database.prepare(`
      UPDATE runs SET status = 'FAILED', state = 'TERMINAL', outcome = 'failed',
        error_code = 'MODEL_STREAM_FAILED', initial_step_pending = 0,
        tool_continuation_pending = 0, ended_at = created_at
      WHERE run_id = ?
    `).run(failedRunId)

    const retried = await fixture.store.retryRun(agentId, failedRunId, 0)
    assert.equal(retried.retry_of_run_id, failedRunId)
    assert.equal(retried.status, 'READY')
    assert.equal(retried.initial_step_pending, true)
    assert.equal(retried.tool_continuation_pending, false)
    assert.equal(fixture.store.database.prepare(
      'SELECT count(*) FROM runs WHERE retry_of_run_id = ?'
    ).pluck().get(failedRunId), 1)

    await assert.rejects(
      fixture.store.retryRun(agentId, failedRunId, 0),
      (error: unknown) => isLensError(error) && error.code === 'RUN_NOT_RETRYABLE'
    )
  })

  void it('does not retry a deterministic model input failure', async () => {
    const fixture = createTestStore(resolve('.'))
    cleanups.push(() => fixture.cleanup())
    const created = await createTaskAndSession(fixture.store)
    const agentId = String((created.agent as Readonly<Record<string, unknown>>).agent_id)
    const failedRunId = String((created.run as Readonly<Record<string, unknown>>).run_id)
    fixture.store.database.prepare(`
      UPDATE runs SET status = 'FAILED', state = 'TERMINAL', outcome = 'failed',
        error_code = 'MODEL_CONTEXT_LIMIT', ended_at = created_at WHERE run_id = ?
    `).run(failedRunId)
    await assert.rejects(
      fixture.store.retryRun(agentId, failedRunId, 0),
      (error: unknown) => isLensError(error) && error.code === 'RUN_NOT_RETRYABLE'
    )
  })
})
