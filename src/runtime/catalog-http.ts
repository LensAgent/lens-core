import { fail } from '../core/domain.js'

const MAX_CATALOG_BYTES = 16 * 1024 * 1024

export async function readCatalogJson(url: URL, headers: Headers, signal: AbortSignal | undefined, fetcher: typeof fetch): Promise<unknown> {
  const timeout = AbortSignal.timeout(15000)
  const operationSignal = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
  let response: Response
  try { response = await fetcher(url, { method: 'GET', headers, redirect: 'error', signal: operationSignal }) }
  catch {
    signal?.throwIfAborted()
    fail('MODEL_CATALOG_UNAVAILABLE', 502, timeout.aborted ? 'The model catalog request timed out.' : 'The model catalog could not be reached.')
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined)
    fail('MODEL_CATALOG_UPSTREAM_FAILED', 502, `The model catalog returned HTTP ${response.status}.`, { upstream_status: response.status })
  }
  const declaredLength = Number(response.headers.get('content-length') ?? 0)
  if (Number.isFinite(declaredLength) && declaredLength > MAX_CATALOG_BYTES) {
    await response.body?.cancel().catch(() => undefined)
    fail('MODEL_CATALOG_INVALID', 502, 'The model catalog response exceeds the 16 MiB limit.')
  }
  let bytes: Buffer
  try {
    if (response.body === null) {
      const raw = await response.arrayBuffer()
      if (raw.byteLength > MAX_CATALOG_BYTES) fail('MODEL_CATALOG_INVALID', 502, 'The model catalog response exceeds the 16 MiB limit.')
      bytes = Buffer.from(raw)
    } else {
      const reader = response.body.getReader() as ReadableStreamDefaultReader<Uint8Array>
      const chunks: Uint8Array[] = []
      let total = 0
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          total += value.byteLength
          if (total > MAX_CATALOG_BYTES) {
            await reader.cancel().catch(() => undefined)
            fail('MODEL_CATALOG_INVALID', 502, 'The model catalog response exceeds the 16 MiB limit.')
          }
          chunks.push(value)
        }
      } finally {
        reader.releaseLock()
      }
      bytes = Buffer.concat(chunks, total)
    }
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'MODEL_CATALOG_INVALID') throw error
    signal?.throwIfAborted()
    fail('MODEL_CATALOG_UNAVAILABLE', 502, timeout.aborted ? 'The model catalog request timed out.' : 'The model catalog could not be read.')
  }
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown }
  catch { fail('MODEL_CATALOG_INVALID', 502, 'The model catalog is not valid JSON.') }
}
