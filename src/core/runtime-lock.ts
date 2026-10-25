import { existsSync, mkdirSync, realpathSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import Database from 'better-sqlite3'
import { fail } from './domain.js'

/** SQLite owns the OS lock, so crashes release it without stale PID-file recovery. */
export function acquireRuntimeLock(root: string, databaseFile: string): () => void {
  const requested = resolve(root, databaseFile)
  mkdirSync(dirname(requested), { recursive: true })
  const canonical = existsSync(requested) ? realpathSync.native(requested)
    : resolve(realpathSync.native(dirname(requested)), basename(requested))
  const lock = new Database(`${canonical}.runtime-lock`, { timeout: 0 })
  try { lock.exec('BEGIN EXCLUSIVE') }
  catch (error) {
    lock.close()
    if (error instanceof Database.SqliteError && error.code === 'SQLITE_BUSY') {
      fail('CORE_ALREADY_RUNNING', 409, 'Another Core runtime already owns this database. Stop it before starting a second runtime.')
    }
    throw error
  }
  return () => { if (lock.open) lock.close() }
}
