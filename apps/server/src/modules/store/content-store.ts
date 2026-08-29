import { randomUUID } from 'node:crypto'
import { lstat, link, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, relative, resolve, sep } from 'node:path'
import { lensError } from '../../../../../packages/contracts/src/index.js'
import { digestBytes } from '../../shared/codec.js'
import type { ArtifactCoordinator } from '../execution/artifact-coordinator.js'

export type ContentStoreMode = 'filesystem' | 'content_addressed'

export interface StoredContent {
  readonly path: string
  readonly sha256: string
  readonly byteLength: number
}

export interface ContentStoreOptions {
  readonly root: string
  readonly mode: ContentStoreMode
  readonly coordinator: ArtifactCoordinator
}

/**
 * Keeps the existing per-artifact layout by default and offers digest-based
 * deduplication as an opt-in compatibility adapter. The Store still owns the
 * Artifact metadata and remains the source of truth for references.
 */
export class ContentAddressedStore {
  readonly #root: string
  readonly #mode: ContentStoreMode
  readonly #coordinator: ArtifactCoordinator

  constructor(options: ContentStoreOptions) {
    this.#root = resolve(options.root)
    this.#mode = options.mode
    this.#coordinator = options.coordinator
  }

  get mode(): ContentStoreMode {
    return this.#mode
  }

  async put(bytes: Uint8Array, fileName: string): Promise<StoredContent> {
    const sha256 = digestBytes(bytes)
    const path = this.#pathFor(sha256, fileName)
    await mkdir(dirname(path), { recursive: true })
    await this.#coordinator.register(path)
    let created = false
    let retained = false
    const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`
    try {
      const existing = await readRegularFile(path)
      if (existing !== null && this.#mode === 'content_addressed') {
        const stored = verifyContent(path, existing, sha256)
        retained = true
        return stored
      }
      await this.#coordinator.register(temporary)
      try {
        await writeFile(temporary, bytes, { flag: 'wx' })
        try {
          await link(temporary, path)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
            if (this.#mode === 'content_addressed') {
              const concurrent = await readRegularFile(path)
              if (concurrent !== null) {
                const stored = verifyContent(path, concurrent, sha256)
                retained = true
                return stored
              }
            }
            throw lensError('RESULT_NORMALIZATION_FAILED', 'The Artifact file already exists.', 422)
          }
          throw error
        }
        created = true
      } finally {
        await rm(temporary, { force: true })
        await this.#coordinator.unregister(temporary)
      }
      const stored = await verifyPath(path, sha256)
      retained = true
      return stored
    } finally {
      if (created && !retained && this.#mode === 'filesystem') {
        await rm(path, { force: true })
      }
      if (!retained) await this.#coordinator.unregister(path)
    }
  }

  async discard(path: string): Promise<void> {
    if (this.#mode === 'content_addressed') return
    await rm(resolve(path), { force: true })
  }

  #pathFor(sha256: string, fileName: string): string {
    if (this.#mode === 'content_addressed') {
      const hex = sha256.slice('sha256:'.length)
      return resolve(this.#root, '.cas', 'sha256', hex.slice(0, 2), hex)
    }
    const path = resolve(this.#root, fileName)
    const relation = relative(this.#root, path)
    if (relation === '' || relation === '..' || relation.startsWith(`..${sep}`)) {
      throw new Error('Artifact file name escapes the content store root.')
    }
    return path
  }
}

async function readRegularFile(path: string): Promise<Uint8Array | null> {
  try {
    const information = await lstat(path)
    if (!information.isFile() || information.isSymbolicLink()) {
      throw new Error('The content store path is not a regular file.')
    }
    return await readFile(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

async function verifyPath(path: string, sha256: string): Promise<StoredContent> {
  const bytes = await readRegularFile(path)
  if (bytes === null) throw new Error('The content store file disappeared after persistence.')
  return verifyContent(path, bytes, sha256)
}

function verifyContent(path: string, bytes: Uint8Array, sha256: string): StoredContent {
  if (digestBytes(bytes) !== sha256) {
    throw new Error('The content store file changed during persistence.')
  }
  return { path, sha256, byteLength: bytes.byteLength }
}
