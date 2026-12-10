import { createHash, randomUUID } from 'node:crypto'
import { lstat, readFile, readdir, stat, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { parse, type ParseError } from 'jsonc-parser'
import { fail } from '../core/domain.js'

/** Additional local configuration files; logical names never accept arbitrary paths. */
export class ConfigFiles {
  #tail: Promise<void> = Promise.resolve()
  constructor(readonly directory: string, readonly reserved: readonly string[] | (() => readonly string[])) {}

  async list(): Promise<readonly string[]> {
    const entries = await readdir(this.directory, { withFileTypes: true })
    const paths = typeof this.reserved === 'function' ? this.reserved() : this.reserved
    const protectedFiles = await Promise.all(paths.map(path => stat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined
      throw error
    })))
    const listed: string[] = []
    for (const entry of entries) {
      if (!entry.isFile() || !/\.jsonc?$/u.test(entry.name) || entry.name.includes('.example.') || /\.identity\.json$/iu.test(entry.name)) continue
      const info = await lstat(resolve(this.directory, entry.name), { bigint: true })
      if (info.isFile() && !protectedFiles.some(file => file?.dev === info.dev && file.ino === info.ino)) listed.push(entry.name)
    }
    return listed.sort()
  }

  async #path(name: string): Promise<string> {
    if (!(await this.list()).includes(name)) fail('CONFIG_FILE_NOT_FOUND', 404, 'Unknown managed configuration file.')
    const path = resolve(this.directory, name)
    if (dirname(path) !== resolve(this.directory) || (await lstat(path)).isSymbolicLink()) fail('CONFIG_FILE_NOT_FOUND', 404, 'Unknown managed configuration file.')
    return path
  }

  async document(name: string): Promise<{ content: string; file_digest: string; pending_restart: readonly string[] }> {
    const content = await readFile(await this.#path(name), 'utf8')
    return { content, file_digest: hash(content), pending_restart: [name] }
  }

  replace(name: string, content: string, expected: string, authorize: () => Promise<void>): Promise<void> {
    const operation = this.#tail.then(async () => {
      await authorize()
      const path = await this.#path(name)
      if (hash(await readFile(path, 'utf8')) !== expected) fail('CONFIG_CONFLICT', 409, 'The configuration file changed.')
      const errors: ParseError[] = []
      const value: unknown = parse(content, errors, { allowTrailingComma: true })
      if (errors.length || value === null || typeof value !== 'object' || Array.isArray(value)) fail('CONFIG_INVALID', 400, 'Configuration must be a JSON object.')
      const temporary = `${path}.${randomUUID()}.tmp`
      try {
        await writeFile(temporary, content, { encoding: 'utf8', mode: 0o600 })
        await authorize()
        if (hash(await readFile(path, 'utf8')) !== expected) fail('CONFIG_CONFLICT', 409, 'The configuration file changed.')
        await rename(temporary, path)
      } finally { await rm(temporary, { force: true }) }
    })
    this.#tail = operation.catch(() => undefined)
    return operation
  }
}

function hash(content: string): string { return createHash('sha256').update(content).digest('hex') }
