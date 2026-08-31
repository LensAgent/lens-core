import { canonicalize } from 'json-canonicalize'
import { fail, type ArtifactOutput, type CapabilityOutput, type Json } from '../core/domain.js'

export interface NormalizedOutput {
  readonly content: Json
  readonly artifacts: readonly ArtifactOutput[]
  readonly truncated: boolean
}

export function normalizeOutput(output: CapabilityOutput, limit: number): NormalizedOutput {
  if (!Number.isSafeInteger(limit) || limit <= 0) fail('RESULT_NORMALIZATION_FAILED', 422, 'Capability output limit is invalid.')
  let remaining = limit
  let truncated = false
  let content: Json = null
  const artifacts: ArtifactOutput[] = []
  const serialized = Buffer.from(typeof output.content === 'string' ? output.content : canonicalize(output.content))
  if (serialized.byteLength <= Math.min(remaining, 65536)) {
    content = structuredClone(output.content)
    remaining -= serialized.byteLength
  } else if (serialized.byteLength <= remaining) {
    artifacts.push({
      name: typeof output.content === 'string' ? 'result.txt' : 'result.json',
      mediaType: typeof output.content === 'string' ? 'text/plain; charset=utf-8' : 'application/json',
      bytes: serialized
    })
    remaining -= serialized.byteLength
  } else if (typeof output.content === 'string') {
    const bytes = utf8Prefix(serialized, remaining)
    if (bytes.byteLength > 0) artifacts.push({ name: 'result.txt', mediaType: 'text/plain; charset=utf-8', bytes })
    remaining -= bytes.byteLength
    truncated = true
  } else {
    truncated = true
  }
  for (const artifact of output.artifacts ?? []) {
    if (artifact.bytes.byteLength <= remaining) {
      artifacts.push({ ...artifact, bytes: Uint8Array.from(artifact.bytes) })
      remaining -= artifact.bytes.byteLength
    } else truncated = true
  }
  return { content, artifacts, truncated }
}

function utf8Prefix(bytes: Uint8Array, limit: number): Uint8Array {
  for (let end = Math.min(bytes.byteLength, limit); end >= Math.max(0, limit - 3); end -= 1) {
    const candidate = bytes.subarray(0, end)
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(candidate)
      return Uint8Array.from(candidate)
    } catch {
      // Try the previous byte boundary until the prefix is valid UTF-8.
    }
  }
  return new Uint8Array()
}
