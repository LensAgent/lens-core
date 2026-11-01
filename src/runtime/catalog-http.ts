import { fail, LensError } from '../core/domain.js'

export async function readCatalogJson(url: URL, headers: Headers, maximum: number, signal: AbortSignal | undefined, fetcher: typeof fetch): Promise<unknown> {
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
  const declared = response.headers.get('content-length')
  if (declared !== null && Number(declared) > maximum) {
    await response.body?.cancel().catch(() => undefined)
    fail('MODEL_CATALOG_TOO_LARGE', 502, 'The model catalog exceeds the size limit.')
  }
  const reader = response.body?.getReader()
  if (reader === undefined) fail('MODEL_CATALOG_INVALID', 502, 'The model catalog has no response body.')
  const chunks: Uint8Array[] = []
  let length = 0
  try {
    for (;;) {
      const part = await reader.read()
      if (part.done) break
      const bytes: unknown = part.value
      if (!(bytes instanceof Uint8Array)) fail('MODEL_CATALOG_INVALID', 502, 'The model catalog returned an invalid response body.')
      length += bytes.byteLength
      if (length > maximum) fail('MODEL_CATALOG_TOO_LARGE', 502, 'The model catalog exceeds the size limit.')
      chunks.push(bytes)
    }
  } catch (error) {
    if (error instanceof LensError) throw error
    signal?.throwIfAborted()
    fail('MODEL_CATALOG_UNAVAILABLE', 502, timeout.aborted ? 'The model catalog request timed out.' : 'The model catalog could not be read.')
  } finally { await reader.cancel().catch(() => undefined) }
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, length))) as unknown }
  catch { fail('MODEL_CATALOG_INVALID', 502, 'The model catalog is not valid JSON.') }
}
