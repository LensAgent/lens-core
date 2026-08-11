import { describe, expect, it } from 'vitest'
import { normalizeAdapterResult } from '../../apps/server/src/modules/execution/result-normalizer.js'

describe('Result normalizer', () => {
  it('counts text, structured data, and Artifacts against one total limit', () => {
    const normalized = normalizeAdapterResult({
      text: 't'.repeat(40),
      structured: { value: 's'.repeat(20) },
      artifacts: [{ name: 'raw.bin', mediaType: 'application/octet-stream', bytes: Buffer.alloc(40, 1) }]
    }, 64)

    expect(normalized.totalBytes).toBeLessThanOrEqual(64)
    expect(normalized.artifacts.reduce((total, artifact) => total + artifact.bytes.byteLength, 0)
      + Buffer.byteLength(normalized.text ?? '')
      + Buffer.byteLength(normalized.structured === null ? '' : JSON.stringify(normalized.structured)))
      .toBeLessThanOrEqual(64)
    expect(normalized.truncated).toBe(true)
  })

  it('moves large text to an Artifact and preserves an explicit failed outcome', () => {
    const normalized = normalizeAdapterResult({
      outcome: 'failed',
      errorCode: 'WORKER_EXIT_NONZERO',
      text: 'x'.repeat(70000)
    }, 80000)

    expect(normalized).toMatchObject({ outcome: 'failed', errorCode: 'WORKER_EXIT_NONZERO', text: null })
    expect(normalized.artifacts).toEqual([
      expect.objectContaining({ name: 'result.txt', mediaType: 'text/plain; charset=utf-8' })
    ])
  })

  it('never labels truncated structured bytes as complete JSON', () => {
    const normalized = normalizeAdapterResult({ structured: { value: 'x'.repeat(200) } }, 64)

    expect(normalized.structured).toBeNull()
    expect(normalized.artifacts).toEqual([])
    expect(normalized.truncated).toBe(true)
  })

  it('keeps a truncated text Artifact valid UTF-8 and omits partial supplied Artifacts', () => {
    const normalized = normalizeAdapterResult({
      text: 'a'.repeat(65536) + '中',
      artifacts: [{
        name: 'payload.json',
        mediaType: 'application/json',
        bytes: Buffer.from('{"complete":true}', 'utf8')
      }]
    }, 65538)

    expect(normalized.artifacts).toHaveLength(1)
    expect(new TextDecoder('utf-8', { fatal: true }).decode(normalized.artifacts[0]?.bytes)).toBe('a'.repeat(65536))
    expect(normalized.truncated).toBe(true)
  })

  it('fails safely when structured output cannot be serialized', () => {
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    expect(() => normalizeAdapterResult({ structured: cyclic }, 1024)).toThrow(
      expect.objectContaining({ code: 'RESULT_NORMALIZATION_FAILED' })
    )
  })
})
