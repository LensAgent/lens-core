import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, relative, resolve, sep } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'
import { fail, type ArtifactOutput, type Json } from '../core/domain.js'
import type { Document, Store } from '../store/store.js'

export class ArtifactStore {
  readonly root: string

  constructor(root: string, directory: string, readonly store: Store, readonly mode: 'filesystem' | 'content_addressed') {
    this.root = resolve(root, directory)
  }

  // Bytes are gzipped on disk; `sha256`/`size_bytes` describe the original, uncompressed content
  // (so identical logical content still dedups by hash regardless of compression, and API
  // consumers see the size they'll actually get back from read()) rather than the stored form.
  async save(projectId: string, artifacts: readonly ArtifactOutput[]): Promise<readonly string[]> {
    const ids: string[] = []
    for (const artifact of artifacts) {
      const sha256 = createHash('sha256').update(artifact.bytes).digest('hex')
      const relativePath = this.mode === 'content_addressed'
        ? `${sha256.slice(0, 2)}/${sha256}`
        : `${projectId}/${sha256}-${safeName(artifact.name)}`
      const path = this.resolve(relativePath)
      await mkdir(dirname(path), { recursive: true })
      const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`
      await writeFile(temporary, gzipSync(artifact.bytes))
      await rename(temporary, path)
      const document = this.store.createArtifact(projectId, {
        name: artifact.name,
        mediaType: artifact.mediaType,
        relativePath,
        sha256,
        sizeBytes: artifact.bytes.byteLength
      })
      ids.push(string(document.id))
    }
    return ids
  }

  async read(artifact: Document): Promise<Buffer> {
    return gunzipSync(await readFile(this.resolve(string(artifact.relative_path))))
  }

  async remove(relativePaths: readonly string[]): Promise<{ readonly deleted: number; readonly failed: number }> {
    const results = await Promise.allSettled(relativePaths.map((entry) => unlink(this.resolve(entry))))
    return {
      deleted: results.filter((entry) => entry.status === 'fulfilled' || fileMissing(entry)).length,
      failed: results.filter((entry) => entry.status === 'rejected' && !fileMissing(entry)).length
    }
  }

  resolve(relativePath: string): string {
    const path = resolve(this.root, relativePath)
    const relation = relative(this.root, path)
    if (relation === '..' || relation.startsWith(`..${sep}`)) fail('ARTIFACT_PATH_INVALID', 503, 'Artifact metadata escapes the Artifact root.')
    return path
  }
}

function fileMissing(result: PromiseSettledResult<void>): boolean {
  if (result.status !== 'rejected') return false
  const reason: unknown = result.reason
  return typeof reason === 'object' && reason !== null && 'code' in reason && reason.code === 'ENOENT'
}

function safeName(value: string): string {
  return basename(value).replace(/[^a-zA-Z0-9._-]/g, '_') || 'artifact'
}

function string(value: Json | undefined): string {
  if (typeof value !== 'string') fail('DATABASE_CORRUPT', 503, 'Artifact metadata is invalid.')
  return value
}
