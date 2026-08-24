import { appendFile, mkdir, rename, rm, stat } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import { lensError } from '../../../../../packages/contracts/src/index.js'
import type { StructuredLogRecord, StructuredLogSink } from './structured-log.js'

export interface RotatingJsonlSettings {
  readonly path: string
  readonly maxFileBytes: number
  readonly maxFiles: number
  readonly retentionDays: number
}

export const DEFAULT_ROTATING_JSONL_SETTINGS: RotatingJsonlSettings = Object.freeze({
  path: 'data/logs/lens.jsonl',
  maxFileBytes: 16 * 1024 * 1024,
  maxFiles: 5,
  retentionDays: 14
})

export class RotatingJsonlSink {
  readonly #path: string
  #tail: Promise<void> = Promise.resolve()

  constructor(workspaceRoot: string, private readonly settings: RotatingJsonlSettings) {
    this.#path = resolveWorkspaceFile(workspaceRoot, settings.path)
  }

  readonly write: StructuredLogSink = (record) => {
    const operation = this.#tail.then(() => this.#append(record))
    this.#tail = operation.catch(() => undefined)
    return operation
  }

  async close(): Promise<void> {
    await this.#tail
  }

  async #append(record: StructuredLogRecord): Promise<void> {
    const line = `${JSON.stringify(record)}\n`
    const bytes = Buffer.byteLength(line)
    await mkdir(dirname(this.#path), { recursive: true })
    await this.#pruneExpired()
    const size = await fileSize(this.#path)
    if (size > 0 && size + bytes > this.settings.maxFileBytes) await this.#rotate()
    await appendFile(this.#path, line, 'utf8')
  }

  async #rotate(): Promise<void> {
    if (this.settings.maxFiles === 1) {
      await rm(this.#path, { force: true })
      return
    }
    const highest = this.settings.maxFiles - 1
    await rm(`${this.#path}.${highest}`, { force: true })
    for (let index = highest - 1; index >= 1; index -= 1) {
      const source = `${this.#path}.${index}`
      if (!await exists(source)) continue
      const destination = `${this.#path}.${index + 1}`
      await rm(destination, { force: true })
      await rename(source, destination)
    }
    if (await exists(this.#path)) await rename(this.#path, `${this.#path}.1`)
  }

  async #pruneExpired(): Promise<void> {
    const cutoff = Date.now() - this.settings.retentionDays * 24 * 60 * 60 * 1000
    for (let index = 1; index < this.settings.maxFiles; index += 1) {
      const candidate = `${this.#path}.${index}`
      try {
        const info = await stat(candidate)
        if (info.mtimeMs < cutoff) await rm(candidate, { force: true })
      } catch (error) {
        if (!isNotFound(error)) throw error
      }
    }
  }
}

function resolveWorkspaceFile(workspaceRoot: string, candidate: string): string {
  if (isAbsolute(candidate)) {
    throw lensError('CONFIG_INVALID', 'The observability log path must be workspace-relative.', 422)
  }
  const root = resolve(workspaceRoot)
  const absolute = resolve(root, candidate)
  const pathFromRoot = relative(root, absolute)
  if (pathFromRoot.length === 0 || pathFromRoot === '..' || pathFromRoot.startsWith(`..\\`)
    || pathFromRoot.startsWith('../') || isAbsolute(pathFromRoot)) {
    throw lensError('CONFIG_INVALID', 'The observability log path must stay inside the Workspace.', 422)
  }
  return absolute
}

async function fileSize(path: string): Promise<number> {
  try {
    return (await stat(path)).size
  } catch (error) {
    if (isNotFound(error)) return 0
    throw error
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch (error) {
    if (isNotFound(error)) return false
    throw error
  }
}

function isNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}
