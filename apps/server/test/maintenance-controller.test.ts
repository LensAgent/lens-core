import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { Value } from '@sinclair/typebox/value'
import { MaintenanceRunBody } from '../src/http/server.js'
import {
  MaintenanceController,
  type MaintenanceControllerDependencies
} from '../src/modules/maintenance/controller.js'

void describe('MAINT-01 maintenance runs', () => {
  void it('requires explicit confirmation', () => {
    assert.equal(Value.Check(MaintenanceRunBody, { confirm: true }), true)
    assert.equal(Value.Check(MaintenanceRunBody, {}), false)
    assert.equal(Value.Check(MaintenanceRunBody, { confirm: false }), false)
    assert.equal(Value.Check(MaintenanceRunBody, { confirm: true, extra: true }), false)
  })

  void it('reports a concurrent cycle as skipped without exposing artifact paths', async () => {
    let releasePurge: (() => void) | undefined
    const purgeStarted = new Promise<void>((resolveStarted) => {
      releasePurge = resolveStarted
    })
    let unblockPurge: (() => void) | undefined
    const purgeBlocked = new Promise<void>((resolveBlocked) => {
      unblockPurge = resolveBlocked
    })
    const dependencies = {
      store: {
        duePurgeTasks: () => [{ task_id: 'task:one', revision: 1 }],
        purgeTask: async () => {
          releasePurge?.()
          await purgeBlocked
          return { ok: true, artifact_paths: ['private/artifact.bin'] }
        },
        artifactFilePaths: () => []
      },
      artifactCoordinator: {
        purgeFiles: () => Promise.resolve(),
        removeUnreferenced: () => Promise.resolve(['private/unreferenced.bin'])
      },
      installRoot: '/tmp/lens-maintenance-test',
      artifactDirectory: 'artifacts',
      historyRetention: () => ({ purgeMode: 'manual' as const, purgeArchivedAfterDays: null }),
      events: { publish: () => undefined }
    } as unknown as MaintenanceControllerDependencies
    const controller = new MaintenanceController(dependencies)

    const firstRun = controller.runCycle()
    await purgeStarted
    assert.deepEqual(await controller.runCycle(), {
      purgedTaskIds: [],
      deletedArtifactFiles: [],
      skipped: true
    })
    unblockPurge?.()
    assert.deepEqual(await firstRun, {
      purgedTaskIds: ['task:one'],
      deletedArtifactFiles: ['private/unreferenced.bin'],
      skipped: false
    })
  })
})
