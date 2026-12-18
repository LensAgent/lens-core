import { canonicalize } from 'json-canonicalize'
import type { ArtifactOutput, CapabilityOutput, Json } from '../core/domain.js'
import type { ArtifactStore } from './artifacts.js'
import { estimateTokens, tokenSlice } from './tokenizer.js'
import { imageByteLimit, isImageMediaType } from './images.js'
import { fail } from '../core/domain.js'

export interface StoredOutput {
  readonly content: Json
  readonly artifacts: readonly string[]
  readonly truncated: boolean
}

export async function storeOutput(projectId: string, output: CapabilityOutput, store: ArtifactStore, preview = true): Promise<StoredOutput> {
  const serialized = typeof output.content === 'string' ? output.content : canonicalize(output.content)
  const large = output.terminalRecords === undefined && estimateTokens(serialized).expected > 12000
  const truncated = preview && large
  const artifacts: ArtifactOutput[] = large
    ? [{
      name: typeof output.content === 'string' ? 'result.txt' : 'result.json',
      mediaType: typeof output.content === 'string' ? 'text/plain; charset=utf-8' : 'application/json',
      bytes: Buffer.from(serialized)
    }]
    : []
  if (preview) artifacts.push(...output.artifacts ?? [])
  else artifacts.unshift(...output.artifacts ?? [])
  for (const artifact of artifacts) {
    if (isImageMediaType(artifact.mediaType) && artifact.bytes.byteLength > imageByteLimit) fail('IMAGE_TOO_LARGE', 413, 'Images must not exceed 5 MiB.')
  }
  const references = output.artifactReferences ?? []
  for (const id of references) store.store.getArtifact(projectId, id)
  // Publish the complete body and attachments before making the Context preview. A failed save
  // must fail the Call, never publish a shortened result whose original cannot be retrieved.
  const artifactIds = artifacts.length ? await store.save(projectId, artifacts) : []
  return {
    content: truncated
      ? `${tokenSlice(serialized, 2000, false)}\n\n[... result truncated; full content is stored in artifacts ...]\n\n${tokenSlice(serialized, 500, true)}`
      : structuredClone(output.content),
    artifacts: [...new Set([...artifactIds, ...references])],
    truncated
  }
}
