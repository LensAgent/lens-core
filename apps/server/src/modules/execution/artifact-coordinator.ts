import { readdir, rm, stat } from 'node:fs/promises'
import { relative, resolve, sep } from 'node:path'
import { Mutex } from '../../shared/mutex.js'

/**
 * In-process Artifact Coordinator per Level 3 `03-sqlite-schema-and-content-store.md` §13.
 *
 * Writers register stable paths before the file appears in the stable directory and
 * unregister them in `finally`. Cleanup holds the same lock from the pending scan to
 * file deletion and skips pending paths, so purge never deletes files whose writes are
 * still in flight.
 */
export class ArtifactCoordinator {
  readonly #mutex = new Mutex()
  readonly #pending = new Set<string>()

  pendingPaths(): readonly string[] {
    return [...this.#pending]
  }

  async stats(root: string): Promise<{
    readonly fileCount: number
    readonly pendingCount: number
    readonly bytes: number
  }> {
    return this.#mutex.runExclusive(async () => {
      const files = await listFiles(resolve(root))
      let bytes = 0
      for (const file of files) {
        bytes += (await stat(file)).size
      }
      return {
        fileCount: files.length,
        pendingCount: this.#pending.size,
        bytes
      }
    })
  }

  async register(path: string): Promise<void> {
    await this.#mutex.runExclusive(() => {
      this.#pending.add(resolve(path))
    })
  }

  async unregister(path: string): Promise<void> {
    await this.#mutex.runExclusive(() => {
      this.#pending.delete(resolve(path))
    })
  }

  async purgeFiles(root: string, paths: readonly string[]): Promise<readonly string[]> {
    return this.#mutex.runExclusive(async () => {
      const absoluteRoot = resolve(root)
      const deleted: string[] = []
      for (const path of paths) {
        const absolute = resolve(path)
        const relation = relative(absoluteRoot, absolute)
        if (relation === '' || relation === '..' || relation.startsWith(`..${sep}`)) continue
        if (this.#pending.has(absolute)) continue
        await rm(absolute, { force: true })
        deleted.push(absolute)
      }
      return deleted
    })
  }

  /**
   * Deletes every file under `root` that is neither referenced by the Store nor
   * still pending. The lock is held from the pending scan to the last deletion,
   * matching Level 3 `03-sqlite-schema-and-content-store.md` §13. Callers must
   * pass a fresh database reference list.
   */
  async removeUnreferenced(root: string, referencedPaths: readonly string[]): Promise<readonly string[]> {
    return this.#mutex.runExclusive(async () => {
      const absoluteRoot = resolve(root)
      const referenced = new Set(referencedPaths.map((path) => resolve(path)))
      const deleted: string[] = []
      for (const file of await listFiles(absoluteRoot)) {
        if (referenced.has(file) || this.#pending.has(file)) continue
        await rm(file, { force: true })
        deleted.push(file)
      }
      return deleted
    })
  }
}

async function listFiles(root: string): Promise<readonly string[]> {
  const files: string[] = []
  const visit = async (directory: string): Promise<void> => {
    let entries
    try {
      entries = await readdir(directory, { withFileTypes: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    for (const entry of entries) {
      const path = resolve(directory, entry.name)
      if (entry.isDirectory()) {
        await visit(path)
      } else if (entry.isFile()) {
        files.push(path)
      }
    }
  }
  await visit(root)
  return files
}
