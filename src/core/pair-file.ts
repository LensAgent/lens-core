import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fail } from './domain.js'

/** Shared writer protocol with Launcher and Executor. */
export async function withPairFileLock<T>(path: string, operation: () => Promise<T>): Promise<T> {
  const lock = `${path}.lock`
  const deadline = performance.now() + 5000
  await mkdir(dirname(path), { recursive: true })
  for (;;) {
    try {
      await mkdir(lock)
      await writeFile(join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, createdAt: Date.now() }), { mode: 0o600 })
      break
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') throw error
      const reaper = `${lock}.reaper`
      let ownsReaper = false
      try {
        await mkdir(reaper)
        ownsReaper = true
        const owner = JSON.parse(await readFile(join(lock, 'owner.json'), 'utf8')) as { pid?: unknown }
        if (typeof owner.pid === 'number' && Number.isSafeInteger(owner.pid) && owner.pid > 0) {
          try { process.kill(owner.pid, 0) } catch (failure) {
            if (errorCode(failure) === 'ESRCH') { await rm(lock, { recursive: true, force: true }); continue }
          }
        }
      } catch { /* Never steal a live or unknown writer's lock or another recovery claim. */ }
      finally { if (ownsReaper) await rm(reaper, { recursive: true, force: true }) }
      if (performance.now() >= deadline) fail('PAIR_FILE_BUSY', 409, 'The pairing store is being updated. Retry after the current writer finishes.')
      await delay(25)
    }
  }
  try { return await operation() } finally { await rm(lock, { recursive: true, force: true }) }
}

export async function writePairFile(path: string, source: string, beforeCommit?: () => Promise<void>): Promise<void> {
  const staging = `${path}.staging`
  await mkdir(staging, { recursive: true, mode: 0o700 })
  const temporary = join(staging, `${process.pid}.${randomUUID()}.tmp`)
  try {
    await writeFile(temporary, source, { encoding: 'utf8', mode: 0o600 })
    const deadline = performance.now() + 500
    for (;;) {
      await beforeCommit?.()
      try { await rename(temporary, path); break }
      catch (error) {
        if (process.platform !== 'win32' || errorCode(error) !== 'EPERM' || performance.now() >= deadline) throw error
        await delay(25)
      }
    }
  } finally { await rm(temporary, { force: true }) }
}

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
}
