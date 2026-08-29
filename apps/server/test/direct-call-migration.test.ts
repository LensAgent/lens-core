import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import Database from 'better-sqlite3'
import { EventBus } from '../src/modules/events/event-bus.js'
import { applySqlMigrationAtomically, openDatabase } from '../src/modules/store/database.js'
import { LensStore } from '../src/modules/store/store.js'
import { createEventBus, createTaskAndSession, definition } from './store-test-helpers.js'

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.()
})

void describe('migration 013 and Direct Call ownership', () => {
  void it('preserves v12 calls and permits Project-owned sessionless calls', async () => {
    const installRoot = resolve('.')
    const directory = mkdtempSync(join(tmpdir(), 'lens-core-v12-'))
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }))
    const databasePath = join(directory, 'lens.db')
    const v12Database = new Database(databasePath)
    v12Database.pragma('foreign_keys = ON')
    v12Database.function('lens_unicode_lower', { deterministic: true }, (value: string) => value.toLowerCase())
    for (const [version, name] of migrationFiles().entries()) {
      applySqlMigrationAtomically(
        v12Database,
        'core',
        version + 1,
        readFileSync(resolve(installRoot, 'migrations', name), 'utf8')
      )
    }
    const v12Store = new LensStore(v12Database, createEventBus())
    const session = await createTaskAndSession(v12Store)
    const aggregate = session.session as Readonly<Record<string, unknown>>
    const legacy = await v12Store.createDirectCall({
      clientId: 'client:legacy',
      idempotencyKey: 'request:legacy',
      projectId: 'project:default',
      sessionId: String(aggregate.session_id),
      requestDigest: 'wire-request-v1:legacy',
      requestedCapability: definition.definition.id,
      definition,
      arguments: {},
      effectScope: 'read_only',
      concurrency: { safe: true, claims: [], reason: 'test' },
      workspaceId: 'workspace:project:default'
    })
    await v12Store.startCall(String(legacy.call_id), Number(legacy.revision))
    await v12Store.completeCall({
      callId: String(legacy.call_id),
      expectedRevision: Number(legacy.revision) + 1,
      outcome: 'success',
      text: 'ok',
      structured: { ok: true },
      truncated: false,
      errorCode: null,
      artifacts: [{
        artifactId: 'artifact:legacy',
        filePath: join(directory, 'legacy.txt'),
        sha256: 'sha256:legacy',
        byteLength: 2,
        mediaType: 'text/plain'
      }]
    })
    v12Store.close()

    const migratedStore = new LensStore(openDatabase(installRoot, databasePath), createEventBus())
    cleanups.push(() => migratedStore.close())
    const preserved = migratedStore.callDetail(String(legacy.call_id))
    assert.equal((preserved.summary as Readonly<Record<string, unknown>>).session_id, aggregate.session_id)
    assert.equal(preserved.result_id === null, false)
    assert.equal(migratedStore.artifactMetadata('artifact:legacy').project_id, 'project:default')
    assert.deepEqual(migratedStore.database.pragma('foreign_key_check'), [])

    await migratedStore.ensureProject({
      projectId: 'project:direct-only',
      name: 'Direct only',
      initialWorkspacePaths: [directory],
      archivedAt: null,
      createdAt: '2026-08-30T00:00:00.000Z',
      updatedAt: '2026-08-30T00:00:00.000Z'
    })
    const sessionless = await migratedStore.createDirectCall({
      clientId: 'client:new',
      idempotencyKey: 'request:new',
      projectId: 'project:direct-only',
      requestDigest: 'wire-request-v2:new',
      requestedCapability: definition.definition.id,
      definition,
      arguments: {},
      effectScope: 'read_only',
      concurrency: { safe: true, claims: [], reason: 'test' },
      workspaceId: 'workspace:project:direct-only'
    })
    assert.equal(sessionless.session_id, null)
    migratedStore.assertProjectAccess('call', String(sessionless.call_id), 'project:direct-only')
    assert.equal(migratedStore.callsPage({ projectId: 'project:direct-only' }).items.some(
      (call) => call.call_id === sessionless.call_id
    ), true)
    assert.equal(await migratedStore.removeProjectIfEmpty('project:direct-only'), false)
  })

  void it('rejects a compatibility Session from a different Project', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'lens-core-cross-project-'))
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }))
    const store = new LensStore(openDatabase(resolve('.'), join(directory, 'lens.db')), new EventBus({
      configDigest: 'config', pairDigest: 'pair', runtimeContractDigest: 'runtime'
    }, { heartbeatIntervalMs: 60_000, maxBufferedEvents: 10, maxBufferedBytes: 1024 }))
    cleanups.push(() => store.close())
    const defaultSession = await createTaskAndSession(store)
    await store.ensureProject({
      projectId: 'project:other',
      name: 'Other',
      initialWorkspacePaths: [directory],
      archivedAt: null,
      createdAt: '2026-08-30T00:00:00.000Z',
      updatedAt: '2026-08-30T00:00:00.000Z'
    })
    const aggregate = defaultSession.session as Readonly<Record<string, unknown>>
    await assert.rejects(store.createDirectCall({
      clientId: 'client:cross',
      idempotencyKey: 'request:cross',
      projectId: 'project:other',
      sessionId: String(aggregate.session_id),
      requestDigest: 'wire-request-v1:cross',
      requestedCapability: definition.definition.id,
      definition,
      arguments: {},
      effectScope: 'read_only',
      concurrency: { safe: true, claims: [], reason: 'test' },
      workspaceId: 'workspace:project:other'
    }), /Session does not belong to the Project/)
  })
})

function migrationFiles(): readonly string[] {
  return [
    '001-core.sql',
    '002-frontend-api.sql',
    '003-context-streams.sql',
    '004-capability-interactions.sql',
    '005-mcp-mrtr.sql',
    '006-ptc-parent-call.sql',
    '007-lifecycle-state-outcome.sql',
    '008-canonical-lifecycle-authority.sql',
    '009-project-session-hierarchy.sql',
    '010-control-surface.sql',
    '011-workspaces.sql',
    '012-project-workspace-integrity.sql'
  ]
}
