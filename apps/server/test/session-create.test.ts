import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import { resolve } from 'node:path'
import { createTaskAndSession, createTestStore } from './store-test-helpers.js'

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.()
})

void describe('CreateSession initial message', () => {
  void it('creates the opening user message, PendingMessage and READY Run atomically', async () => {
    const fixture = createTestStore(resolve('.'))
    cleanups.push(() => fixture.cleanup())
    const created = await createTaskAndSession(fixture.store, {
      initialPrompt: 'System context',
      initialMessage: 'Opening request'
    })
    const agent = created.agent as Readonly<Record<string, unknown>>
    const runtime = created.runtime_session as Readonly<Record<string, unknown>>
    const run = created.run as Readonly<Record<string, unknown>>
    const messages = fixture.store.database.prepare(`
      SELECT role, origin, body_text FROM messages WHERE agent_id = ? ORDER BY created_at, message_id
    `).all(String(agent.agent_id)) as ReadonlyArray<Readonly<Record<string, unknown>>>
    const pending = fixture.store.database.prepare(`
      SELECT message_id, pending_seq FROM pending_messages WHERE session_id = ?
    `).all(String(runtime.session_id)) as ReadonlyArray<Readonly<Record<string, unknown>>>
    const runs = fixture.store.database.prepare(
      'SELECT state, initial_step_pending FROM runs WHERE session_id = ?'
    ).all(String(runtime.session_id)) as ReadonlyArray<Readonly<Record<string, unknown>>>

    assert.deepEqual(new Set(messages.map(({ role, origin, body_text }) =>
      JSON.stringify({ role, origin, body_text }))), new Set([
      JSON.stringify({ role: 'system', origin: 'system', body_text: 'System context' }),
      JSON.stringify({ role: 'user', origin: 'user', body_text: 'Opening request' })
    ]))
    assert.equal(pending.length, 1)
    assert.equal(pending[0]?.pending_seq, 1)
    assert.deepEqual(runs, [{ state: 'READY', initial_step_pending: 1 }])
    assert.equal(run.run_id, fixture.store.database.prepare(
      'SELECT run_id FROM runs WHERE session_id = ?'
    ).pluck().get(String(runtime.session_id)))
  })

  void it('preserves the legacy READY Run behavior when initial_message is omitted', async () => {
    const fixture = createTestStore(resolve('.'))
    cleanups.push(() => fixture.cleanup())
    const created = await createTaskAndSession(fixture.store)
    const runtime = created.runtime_session as Readonly<Record<string, unknown>>
    assert.equal(fixture.store.database.prepare(
      'SELECT count(*) FROM pending_messages WHERE session_id = ?'
    ).pluck().get(String(runtime.session_id)), 0)
    assert.equal(fixture.store.database.prepare(
      "SELECT count(*) FROM runs WHERE session_id = ? AND state = 'READY'"
    ).pluck().get(String(runtime.session_id)), 1)
  })
})
