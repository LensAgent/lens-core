import { lstatSync, renameSync, type BigIntStats } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { resolve, relative, basename, sep, isAbsolute } from 'node:path'

export const STORAGE_IDLE_MS = 30 * 60 * 1000
interface Activity { last: number; generation: number; busy: number }
const activity = new Map<string, Activity>()
const warming = new Set<string>()
const writers = new Set<string>()

export function registerStorageWriter(path: string): void { writers.add(resolve(path)) }
export function assertRewriteCurrent(current: () => boolean): void {
  if (!current()) throw Object.assign(new Error('Storage rewrite was superseded.'), { code: 'STORAGE_REWRITE_CANCELLED' })
}

function entry(path: string, now = Date.now()): Activity {
  const key = resolve(path)
  let value = activity.get(key)
  if (value === undefined) { value = { last: now, generation: 0, busy: 0 }; activity.set(key, value) }
  return value
}

export function touchStorageFile(path: string): void {
  const value = entry(path)
  value.last = Date.now()
  value.generation++
}

/** Keep readers and writers busy for their entire operation, including open/rename. */
export function beginStorageAccess(path: string): () => void {
  touchStorageFile(path)
  const value = entry(path)
  value.busy++
  return () => { value.busy--; value.last = Date.now(); value.generation++ }
}

export function requestStorageWarm(path: string): void { warming.add(resolve(path)) }

export type FileRewriter = (path: string, publish: (temporary: string) => boolean, warm: boolean, current: () => boolean) => Promise<'updated' | 'unchanged' | 'skipped'> | Promise<void>
export interface CoolingTarget { directory: string; accepts: (name: string) => boolean; rewrite: FileRewriter }

/** One bounded native compression job at a time. Activity and filesystem identity guard publication. */
export class FileStorageMaintenance {
  readonly #timer: NodeJS.Timeout
  #running: Promise<void> | undefined
  #closed = false
  #error: unknown
  readonly #cold = new Map<string, string>()
  readonly #failures = new Map<string, { stamp: string; generation: number; attempts: number; retryAt: number }>()

  constructor(readonly targets: readonly CoolingTarget[], readonly idleMs = STORAGE_IDLE_MS, intervalMs = 60000) {
    this.#timer = setInterval(() => { void this.runOnce().catch((error: unknown) => {
      this.#error = error
      process.stderr.write('Lens storage: background file cooling failed.\n')
    }) }, intervalMs)
    this.#timer.unref()
  }

  get error(): unknown { return this.#error }

  runOnce(now = Date.now()): Promise<void> {
    this.#running ??= this.#run(now).finally(() => { this.#running = undefined })
    return this.#running
  }

  async #run(now: number): Promise<void> {
    const failures: unknown[] = []
    const seen = new Set<string>()
    for (const target of this.targets) {
      for await (const path of walk(target.directory, target.accepts)) {
        seen.add(path)
        if (this.#closed) return
        if (!mayCoolActive(path)) continue
        const state = entry(path, now)
        const warm = warming.has(path)
        if (state.busy > 0 || (!warm && now - state.last < this.idleMs)) continue
        const expected = fileIdentity(path)
        if (expected === undefined || (!warm && this.#cold.get(path) === expected)) {
          if (expected === undefined) warming.delete(path)
          continue
        }
        const generation = state.generation
        const failed = this.#failures.get(path)
        const sameFailure = failed?.stamp === expected && failed.generation === generation
        if (sameFailure && now < failed.retryAt) continue
        const current = () => !this.#closed && activity.get(path) === state && state.busy === 0 && state.generation === generation
        try {
          const outcome = await target.rewrite(path, temporary => {
            // No await between the checks and replacement: synchronous audit appends cannot interleave.
            if (!current() || fileIdentity(path) !== expected) return false
            renameSync(temporary, path)
            if (warm) {
              warming.delete(path)
              this.#cold.delete(path)
            } else {
              const updated = fileIdentity(path)
              if (updated !== undefined) this.#cold.set(path, updated)
            }
            return true
          }, warm, current)
          if (outcome === 'unchanged') {
            if (warm) warming.delete(path)
            else this.#cold.set(path, expected)
          }
          this.#failures.delete(path)
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code
          if (code !== 'ENOENT' && code !== 'STORAGE_REWRITE_CANCELLED') {
            failures.push(error)
            const attempts = sameFailure ? failed.attempts + 1 : 1
            this.#failures.set(path, { stamp: expected, generation, attempts, retryAt: now + Math.min(3600000, 60000 * 2 ** Math.min(attempts - 1, 6)) })
          }
        }
      }
    }
    for (const [path, state] of activity) {
      if (seen.has(path) || state.busy > 0 || state.last > now || !this.targets.some(target => {
        const within = relative(resolve(target.directory), path)
        return within !== '..' && !within.startsWith(`..${sep}`) && !isAbsolute(within) && target.accepts(basename(path))
      })) continue
      activity.delete(path)
      warming.delete(path)
      writers.delete(path)
      this.#cold.delete(path)
      this.#failures.delete(path)
    }
    if (failures.length > 0) throw new AggregateError(failures, 'Some storage files could not be converted.')
    if (this.#failures.size === 0) this.#error = undefined
  }

  async close(): Promise<void> {
    this.#closed = true
    clearInterval(this.#timer)
    await this.#running
  }
}

function mayCoolActive(path: string): boolean {
  if (!path.endsWith('.active.zlog') || writers.has(path)) return true
  const owner = /\.p(\d+)\.active\.zlog$/u.exec(path)
  if (owner === null) return false
  try { process.kill(Number(owner[1]), 0); return false }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH' }
}

function fileIdentity(path: string): string | undefined {
  let stat: BigIntStats
  try { stat = lstatSync(path, { bigint: true }) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
  if (!stat.isFile()) return undefined
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
}

async function* walk(directory: string, accepts: (name: string) => boolean): AsyncGenerator<string> {
  let entries
  try { entries = await readdir(directory, { withFileTypes: true }) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error }
  for (const item of entries) {
    const path = resolve(directory, item.name)
    if (item.isDirectory()) yield* walk(path, accepts)
    else if (item.isFile() && accepts(item.name)) yield path
  }
}
