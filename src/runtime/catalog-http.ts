import { fail } from '../core/domain.js'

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
  let bytes: ArrayBuffer
  try { bytes = await response.arrayBuffer() }
  catch {
    signal?.throwIfAborted()
    fail('MODEL_CATALOG_UNAVAILABLE', 502, timeout.aborted ? 'The model catalog request timed out.' : 'The model catalog could not be read.')
  }
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown }
  catch { fail('MODEL_CATALOG_INVALID', 502, 'The model catalog is not valid JSON.') }
}
