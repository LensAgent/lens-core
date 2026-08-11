import type { AdapterOutput, ArtifactCandidate, ErrorCode } from '../../../../../packages/contracts/src/index.js'
import { lensError } from '../../../../../packages/contracts/src/index.js'
import { canonicalJson } from '../../shared/codec.js'

export interface NormalizedResult {
  readonly outcome: 'success' | 'failed'
  readonly errorCode: ErrorCode | null
  readonly text: string | null
  readonly structured: Readonly<Record<string, unknown>> | readonly unknown[] | null
  readonly artifacts: readonly ArtifactCandidate[]
  readonly truncated: boolean
  readonly totalBytes: number
}

export function normalizeAdapterResult(output: AdapterOutput, totalLimitBytes: number): NormalizedResult {
  if (!Number.isSafeInteger(totalLimitBytes) || totalLimitBytes <= 0) {
    throw lensError('RESULT_NORMALIZATION_FAILED', 'The Result output limit is invalid.', 422)
  }
  try {
    const outcome = output.outcome ?? 'success'
    const errorCode = outcome === 'failed' ? output.errorCode ?? 'INTERNAL_ERROR' : null
    let remaining = totalLimitBytes
    let truncated = false
    let structured: NormalizedResult['structured'] = null
    const artifacts: ArtifactCandidate[] = []

    if (output.structured !== undefined) {
      const serialized = Buffer.from(canonicalJson(output.structured), 'utf8')
      if (serialized.byteLength <= remaining && serialized.byteLength <= inlineLimit(totalLimitBytes)) {
        structured = structuredClone(output.structured)
        remaining -= serialized.byteLength
      } else if (serialized.byteLength <= remaining) {
        artifacts.push({ name: 'structured-result.json', mediaType: 'application/json', bytes: serialized })
        remaining -= serialized.byteLength
      } else {
        truncated = true
      }
    }

    let text: string | null = null
    if (output.text !== undefined) {
      const normalizedText = Buffer.from(output.text, 'utf8').toString('utf8')
      const textBytes = Buffer.from(normalizedText, 'utf8')
      if (textBytes.byteLength <= remaining && textBytes.byteLength <= inlineLimit(totalLimitBytes)) {
        text = normalizedText
        remaining -= textBytes.byteLength
      } else {
        const bytes = takeUtf8Bytes(textBytes, remaining)
        if (bytes.byteLength > 0) {
          artifacts.push({ name: 'result.txt', mediaType: 'text/plain; charset=utf-8', bytes })
          remaining -= bytes.byteLength
        }
        truncated ||= bytes.byteLength < textBytes.byteLength
      }
    }

    for (const candidate of output.artifacts ?? []) {
      if (!(candidate.bytes instanceof Uint8Array) || candidate.name.length === 0 || candidate.mediaType.length === 0) {
        throw new TypeError('An Artifact candidate is invalid.')
      }
      if (candidate.bytes.byteLength <= remaining) {
        const bytes = Uint8Array.from(candidate.bytes)
        artifacts.push({ ...candidate, bytes })
        remaining -= bytes.byteLength
      } else {
        truncated = true
      }
    }

    return Object.freeze({
      outcome,
      errorCode,
      text,
      structured,
      artifacts: Object.freeze(artifacts),
      truncated,
      totalBytes: totalLimitBytes - remaining
    })
  } catch (cause) {
    if (typeof cause === 'object' && cause !== null && 'code' in cause
      && cause.code === 'RESULT_NORMALIZATION_FAILED') throw cause
    throw lensError('RESULT_NORMALIZATION_FAILED', 'The Adapter output could not be normalized.', 422, { cause })
  }
}

function inlineLimit(totalLimitBytes: number): number {
  return Math.min(totalLimitBytes, 64 * 1024)
}

function takeUtf8Bytes(input: Uint8Array, limit: number): Uint8Array {
  if (limit <= 0) return new Uint8Array()
  if (input.byteLength <= limit) return Uint8Array.from(input)
  const minimum = Math.max(0, limit - 3)
  for (let end = limit; end >= minimum; end -= 1) {
    const candidate = input.subarray(0, end)
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(candidate)
      return Uint8Array.from(candidate)
    } catch {
      // A UTF-8 code point crosses the byte limit.
    }
  }
  return new Uint8Array()
}
