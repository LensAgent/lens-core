import { resolve } from 'node:path'
import { isLensError } from '../../../../../packages/contracts/src/index.js'
import { now } from '../../shared/codec.js'
import type { EventPublisher } from '../events/event-bus.js'
import type { ArtifactCoordinator } from '../execution/artifact-coordinator.js'
import type { LensStore } from '../store/store.js'

export interface HistoryRetentionSettings {
  readonly purgeMode: 'manual' | 'after_days'
  readonly purgeArchivedAfterDays: number | null
}

export interface MaintenanceRunResult {
  readonly purgedTaskIds: readonly string[]
  readonly deletedArtifactFiles: readonly string[]
  readonly skipped: boolean
}

export interface MaintenanceControllerDependencies {
  readonly store: LensStore
  readonly artifactCoordinator: ArtifactCoordinator
  readonly installRoot: string
  readonly artifactDirectory: string
  readonly historyRetention: () => HistoryRetentionSettings
  readonly events: EventPublisher
  readonly intervalMs?: number
}

/**
 * Background maintenance per Level 2 §Task archival and Level 3
 * `03-sqlite-schema-and-content-store.md` §13–14:
 *
 * - Archived Task purge: an explicit `purge_after` is always honored; with
 *   `purgeMode=after_days`, Tasks archived without one become due after the
 *   configured day count. Every purge still runs the Store reference checks
 *   (`PURGE_REFERENCE_CONFLICT` and pending Artifact writes are retried next cycle).
 * - Artifact file GC: deletes files with no database reference, skipping pending
 *   paths, and retries file deletion that failed after a committed purge.
 */
export class MaintenanceController {
  readonly #intervalMs: number
  #timer: NodeJS.Timeout | null = null
  #running = false

  constructor(private readonly dependencies: MaintenanceControllerDependencies) {
    this.#intervalMs = dependencies.intervalMs ?? 60 * 60 * 1000
  }

  start(): void {
    if (this.#timer !== null) return
    this.#timer = setInterval(() => {
      void this.runCycle()
    }, this.#intervalMs)
  }

  stop(): void {
    if (this.#timer === null) return
    clearInterval(this.#timer)
    this.#timer = null
  }

  async runCycle(): Promise<MaintenanceRunResult> {
    if (this.#running) return { purgedTaskIds: [], deletedArtifactFiles: [], skipped: true }
    this.#running = true
    try {
      const retention = this.dependencies.historyRetention()
      const afterDays = retention.purgeMode === 'after_days' ? retention.purgeArchivedAfterDays : null
      const artifactRoot = resolve(this.dependencies.installRoot, this.dependencies.artifactDirectory)
      const purgedTaskIds: string[] = []
      for (const task of this.dependencies.store.duePurgeTasks({ now: now(), afterDays })) {
        try {
          const purged = await this.dependencies.store.purgeTask(task.task_id, task.revision)
          await this.dependencies.artifactCoordinator.purgeFiles(artifactRoot, purged.artifact_paths)
          purgedTaskIds.push(task.task_id)
        } catch (error) {
          this.dependencies.events.publish({
            kind: 'runtime.notice',
            code: 'maintenance_purge_failed',
            details: {
              task_id: task.task_id,
              error_code: isLensError(error) ? error.code : 'INTERNAL_ERROR'
            },
            occurred_at: now()
          })
        }
      }
      let deletedArtifactFiles: readonly string[] = []
      try {
        deletedArtifactFiles = await this.dependencies.artifactCoordinator.removeUnreferenced(
          artifactRoot,
          this.dependencies.store.artifactFilePaths()
        )
      } catch (error) {
        this.dependencies.events.publish({
          kind: 'runtime.notice',
          code: 'maintenance_gc_failed',
          details: {
            error_code: isLensError(error) ? error.code : 'INTERNAL_ERROR'
          },
          occurred_at: now()
        })
      }
      return { purgedTaskIds, deletedArtifactFiles, skipped: false }
    } finally {
      this.#running = false
    }
  }
}
