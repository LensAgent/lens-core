import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fail } from './domain.js'

const writers = new Map<string, Promise<void>>()

function lockKey(path: string): string {
  const normalized = resolve(path)
  return process.platform === 'win32' || process.platform === 'darwin' ? normalized.toLowerCase() : normalized
}

function isSqliteBusy(error: unknown): boolean {
  if (!(error instanceof Error) || !('errcode' in error) || typeof error.errcode !== 'number') return false
  const primary = error.errcode & 0xff
  return primary === 5 || primary === 6
}

/** Core, Launcher and Executor serialize the full read/check/replace operation on the same SQLite file. */
export async function withPairFileLock<T>(path: string, operation: () => Promise<T>): Promise<T> {
  const normalized = resolve(path)
  const key = lockKey(normalized)
  const previous = writers.get(key) ?? Promise.resolve()
  const result = previous.then(() => lockAndUpdate(normalized, operation))
  const tail = result.then(() => undefined, () => undefined)
  writers.set(key, tail)
  try { return await result } finally { if (writers.get(key) === tail) writers.delete(key) }
}

async function lockAndUpdate<T>(path: string, operation: () => Promise<T>): Promise<T> {
  await mkdir(dirname(path), { recursive: true })
  const deadline = performance.now() + 5000
  let lock: DatabaseSync | undefined
  try {
    for (;;) {
      try {
        lock ??= new DatabaseSync(`${path}.lock.sqlite`)
        lock.exec('BEGIN EXCLUSIVE')
        break
      } catch (error) {
        if (!isSqliteBusy(error)) throw error
        if (performance.now() >= deadline) fail('PAIR_FILE_BUSY', 409, 'The pairing store is being updated.')
        await delay(25)
      }
    }
    return await operation()
  } finally { lock?.close() }
}

export async function writePairFile(path: string, source: string, beforeCommit?: () => Promise<void>): Promise<void> {
  const staging = `${path}.staging`
  await mkdir(staging, { recursive: true, mode: 0o700 })
  const temporary = join(staging, `${process.pid}.${randomUUID()}.tmp`)
  try {
    await writeFile(temporary, source, { encoding: 'utf8', mode: 0o600, flush: true })
    const deadline = performance.now() + 500
    for (;;) {
      await beforeCommit?.()
      try { await rename(temporary, path); break }
      catch (error) {
        if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(String(errorCode(error))) || performance.now() >= deadline) throw error
        await delay(25)
      }
    }
  } finally { await rm(temporary, { force: true }) }
}

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
}
