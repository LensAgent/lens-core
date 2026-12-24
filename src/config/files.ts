import { createHash } from 'node:crypto'
import { lstat, readFile, readdir, stat } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { parse, visit, type ParseError } from 'jsonc-parser'
import { fail } from '../core/domain.js'
import { withPairFileLock, writePairFile as writeManagedFile } from '../core/pair-file.js'

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const MANAGED_CONFIG_NAME = /^[A-Za-z0-9._-]+\.jsonc?$/iu

export function assertNoPrototypeKeys(source: string): void {
  let forbidden: string | undefined
  visit(source, {
    onObjectProperty(property) {
      if (forbidden === undefined && FORBIDDEN_KEYS.has(property)) forbidden = property
    }
  })
  if (forbidden !== undefined) {
    fail('CONFIG_INVALID', 400, `Forbidden property name "${forbidden}" in configuration.`)
  }
}

/** Additional local configuration files; logical names never accept arbitrary paths. */
export class ConfigFiles {
  #tail: Promise<void> = Promise.resolve()
  constructor(readonly directory: string, readonly reserved: readonly string[] | (() => readonly string[])) {}

  async list(): Promise<readonly string[]> {
    const entries = await readdir(this.directory, { withFileTypes: true })
    const paths = typeof this.reserved === 'function' ? this.reserved() : this.reserved
    const protectedFiles = await Promise.all(paths.map(path => stat(path, { bigint: true }).catch((error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
      throw error
    })))
    const listed: string[] = []
    for (const entry of entries) {
      if (!entry.isFile() || !MANAGED_CONFIG_NAME.test(entry.name) || /\.example\./iu.test(entry.name) || /[.-]identity\.json$/iu.test(entry.name)) continue
      const info = await lstat(resolve(this.directory, entry.name), { bigint: true })
      if (info.isFile() && !protectedFiles.some(file => file?.dev === info.dev && file.ino === info.ino)) listed.push(entry.name)
    }
    return listed.sort()
  }

  async #path(name: string): Promise<string> {
    if (!MANAGED_CONFIG_NAME.test(name) || /\.example\./iu.test(name) || /[.-]identity\.json$/iu.test(name)) {
      fail('CONFIG_FILE_NOT_FOUND', 404, 'Unknown managed configuration file.')
    }
    const path = resolve(this.directory, name)
    if (dirname(path) !== resolve(this.directory)) fail('CONFIG_FILE_NOT_FOUND', 404, 'Unknown managed configuration file.')
    let info
    try { info = await lstat(path, { bigint: true }) }
    catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') fail('CONFIG_FILE_NOT_FOUND', 404, 'Unknown managed configuration file.')
      throw error
    }
    if (!info.isFile() || info.isSymbolicLink()) fail('CONFIG_FILE_NOT_FOUND', 404, 'Unknown managed configuration file.')
    const reservedPaths = typeof this.reserved === 'function' ? this.reserved() : this.reserved
    for (const reserved of reservedPaths) {
      const reservedInfo = await stat(reserved, { bigint: true }).catch((error: unknown) => {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
        throw error
      })
      if (reservedInfo?.dev === info.dev && reservedInfo.ino === info.ino) fail('CONFIG_FILE_NOT_FOUND', 404, 'Unknown managed configuration file.')
    }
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
      await withPairFileLock(path, async () => {
        if (hash(await readFile(path, 'utf8')) !== expected) fail('CONFIG_CONFLICT', 409, 'The configuration file changed.')
        assertNoPrototypeKeys(content)
        if (name.toLowerCase().endsWith('.json')) {
          let parsed: unknown
          try { parsed = JSON.parse(content) } catch { fail('CONFIG_INVALID', 400, 'Configuration must be valid JSON.') }
          if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) fail('CONFIG_INVALID', 400, 'Configuration must be a JSON object.')
        } else {
          const errors: ParseError[] = []
          const value: unknown = parse(content, errors, { allowTrailingComma: true })
          if (errors.length || value === null || typeof value !== 'object' || Array.isArray(value)) fail('CONFIG_INVALID', 400, 'Configuration must be a JSON object.')
        }
        await writeManagedFile(path, content, async () => {
          await authorize()
          await this.#path(name)
          if (hash(await readFile(path, 'utf8')) !== expected) fail('CONFIG_CONFLICT', 409, 'The configuration file changed.')
        })
      })
    })
    this.#tail = operation.catch(() => undefined)
    return operation
  }
}

function hash(content: string): string { return createHash('sha256').update(content).digest('hex') }
