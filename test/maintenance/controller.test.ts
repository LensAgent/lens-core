import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EventBus } from '../../apps/server/src/modules/events/event-bus.js'
import { ArtifactCoordinator } from '../../apps/server/src/modules/execution/artifact-coordinator.js'
import { MaintenanceController } from '../../apps/server/src/modules/maintenance/controller.js'
import { openDatabase } from '../../apps/server/src/modules/store/database.js'
import { LensStore } from '../../apps/server/src/modules/store/store.js'

const temporary: string[] = []

afterEach(async () => Promise.all(
  temporary.splice(0).map((path) => rm(path, { recursive: true, force: true }))
))

describe('Maintenance controller', () => {
  it('purges Tasks whose explicit purge_after is due even in manual mode', async () => {
    const fixture = await createMaintenanceFixture({ purgeMode: 'manual', purgeArchivedAfterDays: null })
    const task = await fixture.store.createTask('Due explicit purge')
    await fixture.store.createAgent({
      taskId: String(task.task_id), name: 'Agent',
      defaults: { model: 'test/model', modelReasoningEffort: 'medium', policyPreset: 'Read' },
      definitions: []
    })
    const current = fixture.store.taskDetail(String(task.task_id)).task as Readonly<Record<string, unknown>>
    await fixture.store.archiveTask(String(task.task_id), Number(current.revision), '2000-01-01T00:00:00.000Z')

    const result = await fixture.controller.runCycle()

    expect(result.purgedTasks).toBe(1)
    expect(fixture.store.taskPage('all').items).toHaveLength(0)
    expect(fixture.store.database.prepare('SELECT COUNT(*) FROM agents').pluck().get()).toBe(0)
    fixture.store.close()
  })

  it('purges Tasks after the configured day count when purge_after is not set', async () => {
    const fixture = await createMaintenanceFixture({ purgeMode: 'after_days', purgeArchivedAfterDays: 7 })
    const task = await fixture.store.createTask('Due by days')
    await fixture.store.createAgent({
      taskId: String(task.task_id), name: 'Agent',
      defaults: { model: 'test/model', modelReasoningEffort: 'medium', policyPreset: 'Read' },
      definitions: []
    })
    const current = fixture.store.taskDetail(String(task.task_id)).task as Readonly<Record<string, unknown>>
    await fixture.store.archiveTask(String(task.task_id), Number(current.revision), null)
    const oldArchive = new Date(Date.now() - 8 * 86_400_000).toISOString()
    fixture.store.database.prepare(`
      UPDATE tasks SET archived_at = ?, revision = revision + 1 WHERE task_id = ?
    `).run(oldArchive, task.task_id)

    const result = await fixture.controller.runCycle()

    expect(result.purgedTasks).toBe(1)
    expect(fixture.store.taskPage('all').items).toHaveLength(0)
    fixture.store.close()
  })

  it('keeps Tasks that are not yet due', async () => {
    const fixture = await createMaintenanceFixture({ purgeMode: 'after_days', purgeArchivedAfterDays: 7 })
    const task = await fixture.store.createTask('Not yet due')
    await fixture.store.createAgent({
      taskId: String(task.task_id), name: 'Agent',
      defaults: { model: 'test/model', modelReasoningEffort: 'medium', policyPreset: 'Read' },
      definitions: []
    })
    const current = fixture.store.taskDetail(String(task.task_id)).task as Readonly<Record<string, unknown>>
    await fixture.store.archiveTask(String(task.task_id), Number(current.revision), null)

    const result = await fixture.controller.runCycle()

    expect(result.purgedTasks).toBe(0)
    expect(fixture.store.taskPage('all').items).toHaveLength(1)
    fixture.store.close()
  })

  it('deletes unreferenced Artifact files and keeps referenced and pending ones', async () => {
    const fixture = await createMaintenanceFixture({ purgeMode: 'manual', purgeArchivedAfterDays: null })
    const artifactRoot = resolve(fixture.root, 'artifacts')
    const stray = join(artifactRoot, 'stray.bin')
    const referenced = join(artifactRoot, 'referenced.bin')
    const pending = join(artifactRoot, 'pending.bin')
    await mkdir(artifactRoot, { recursive: true })
    await writeFile(stray, 'stray', 'utf8')
    await writeFile(referenced, 'referenced', 'utf8')
    await writeFile(pending, 'pending', 'utf8')
    fixture.store.database.prepare(`
      INSERT INTO artifacts(artifact_id, producer_call_id, file_path, sha256, byte_length, media_type, created_at)
      VALUES (?, NULL, ?, ?, ?, ?, ?)
    `).run('artifact:referenced', referenced, 'sha256:file', 1, 'application/octet-stream', new Date().toISOString())
    await fixture.artifacts.register(pending)

    const result = await fixture.controller.runCycle()

    expect(result.deletedArtifactFiles).toEqual([stray])
    await expect(readdir(artifactRoot)).resolves.toEqual(['pending.bin', 'referenced.bin'])
    await fixture.artifacts.unregister(pending)
    fixture.store.close()
  })

  it('publishes a runtime notice for a failed purge and retries on the next cycle', async () => {
    const fixture = await createMaintenanceFixture({ purgeMode: 'manual', purgeArchivedAfterDays: null })
    const task = await fixture.store.createTask('Conflicted purge')
    await fixture.store.createAgent({
      taskId: String(task.task_id), name: 'Agent',
      defaults: { model: 'test/model', modelReasoningEffort: 'medium', policyPreset: 'Read' },
      definitions: []
    })
    const current = fixture.store.taskDetail(String(task.task_id)).task as Readonly<Record<string, unknown>>
    await fixture.store.archiveTask(String(task.task_id), Number(current.revision), '2000-01-01T00:00:00.000Z')
    const sessionId = fixture.store.database.prepare(`
      SELECT session_id FROM agent_sessions WHERE agent_id IN (SELECT agent_id FROM agents WHERE task_id = ?)
    `).pluck().get(String(task.task_id)) as string
    // Simulate an object becoming active again after the eligibility scan.
    fixture.store.database.prepare(`
      INSERT INTO runs(run_id, session_id, status, created_at) VALUES (?, ?, 'READY', ?)
    `).run('run:conflict', sessionId, new Date().toISOString())
    const subscription = await fixture.events.subscribe()

    await fixture.controller.runCycle()

    const ready = await subscription.next()
    expect(ready?.kind).toBe('runtime.notice')
    expect(ready).toMatchObject({ code: 'subscription.ready' })
    const notice = await subscription.next()
    expect(notice).toMatchObject({ kind: 'runtime.notice', code: 'maintenance_purge_failed' })
    if (notice === null || notice.kind !== 'runtime.notice') throw new TypeError('Expected a runtime notice.')
    expect((notice.details ?? {}) as Readonly<Record<string, unknown>>).toMatchObject({
      task_id: String(task.task_id),
      error_code: 'TASK_NOT_ARCHIVABLE'
    })
    subscription.close()
    expect(fixture.store.taskPage('all').items).toHaveLength(1)
    // Remove the conflicting Run; the next cycle retries and succeeds.
    fixture.store.database.prepare('DELETE FROM runs WHERE run_id = ?').run('run:conflict')
    const retried = await fixture.controller.runCycle()
    expect(retried.purgedTasks).toBe(1)
    expect(fixture.store.taskPage('all').items).toHaveLength(0)
    fixture.store.close()
  })

  it('stops its timer without further cycles', async () => {
    const fixture = await createMaintenanceFixture({ purgeMode: 'manual', purgeArchivedAfterDays: null }, 10)
    let cycles = 0
    const original = fixture.controller.runCycle.bind(fixture.controller)
    fixture.controller.runCycle = async () => {
      cycles += 1
      return original()
    }
    fixture.controller.start()
    await new Promise((resolveWait) => setTimeout(resolveWait, 45))
    fixture.controller.stop()
    await new Promise((resolveWait) => setTimeout(resolveWait, 35))
    const settled = cycles
    await new Promise((resolveWait) => setTimeout(resolveWait, 35))
    expect(cycles).toBe(settled)
    expect(settled).toBeGreaterThan(0)
    fixture.store.close()
  })
})

async function createMaintenanceFixture(
  retention: { readonly purgeMode: 'manual' | 'after_days'; readonly purgeArchivedAfterDays: number | null },
  intervalMs = 60_000
): Promise<{
  readonly root: string
  readonly store: LensStore
  readonly events: EventBus
  readonly artifacts: ArtifactCoordinator
  readonly controller: MaintenanceController
}> {
  const root = await mkdtemp(join(tmpdir(), 'lens-maintenance-'))
  temporary.push(root)
  const events = new EventBus({ configDigest: 'c', pairDigest: 'p', runtimeContractDigest: 'r' }, {
    heartbeatIntervalMs: 15000, maxBufferedEvents: 100, maxBufferedBytes: 65536
  })
  const artifacts = new ArtifactCoordinator()
  const store = new LensStore(openDatabase(resolve('.'), join(root, 'lens.db')), events, artifacts)
  const controller = new MaintenanceController({
    store,
    artifactCoordinator: artifacts,
    workspaceRoot: root,
    artifactDirectory: 'artifacts',
    historyRetention: () => retention,
    events,
    intervalMs
  })
  return { root, store, events, artifacts, controller }
}
