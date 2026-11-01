import { resolveSecret } from '../config/runtime.js'
import type { HarnessConfig } from '../config/schema.js'
import { fail, LensError } from '../core/domain.js'

type Provider = HarnessConfig['providers'][string]
const MAX_CATALOG_BYTES = 2 * 1024 * 1024
const MAX_MODELS = 10000

export async function listProviderModels(provider: Provider, signal?: AbortSignal, fetcher: typeof fetch = fetch): Promise<readonly string[]> {
  if (provider.adapter !== '@ai-sdk/openai' && provider.adapter !== '@ai-sdk/openai-compatible') {
    fail('MODEL_CATALOG_UNSUPPORTED', 400, 'This Provider adapter does not support model listing.')
  }
  const base = provider.options.baseURL ?? (provider.adapter === '@ai-sdk/openai' ? 'https://api.openai.com/v1' : undefined)
  if (base === undefined) fail('CONFIG_INVALID', 503, 'This Provider requires a base URL.')
  let url: URL
  try { url = new URL(base) } catch { fail('MODEL_CATALOG_URL_INVALID', 400, 'The Provider base URL is invalid.') }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    fail('MODEL_CATALOG_URL_INVALID', 400, 'The Provider base URL cannot be used for model listing.')
  }
  url.pathname = `${url.pathname.replace(/\/+$/u, '')}/models`
  const headers = new Headers(provider.options.headers)
  const credential = resolveSecret(provider.options.apiKey) ?? (provider.adapter === '@ai-sdk/openai' ? process.env.OPENAI_API_KEY : undefined)
  if (credential !== undefined && credential.length > 0) headers.set('authorization', `Bearer ${credential}`)
  if (provider.adapter === '@ai-sdk/openai' && !headers.has('authorization')) fail('MODEL_CREDENTIAL_MISSING', 503, 'The Provider credential is not configured.')
  const timeout = AbortSignal.timeout(15000)
  const operationSignal = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
  let response: Response
  try { response = await fetcher(url, { method: 'GET', headers, redirect: 'error', signal: operationSignal }) }
  catch {
    signal?.throwIfAborted()
    fail('MODEL_CATALOG_UNAVAILABLE', 502, timeout.aborted ? 'The Provider model listing timed out.' : 'The Provider model listing could not be reached.')
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined)
    fail('MODEL_CATALOG_UPSTREAM_FAILED', 502, `The Provider model listing returned HTTP ${response.status}.`, { upstream_status: response.status })
  }
  const declared = response.headers.get('content-length')
  if (declared !== null && Number(declared) > MAX_CATALOG_BYTES) {
    await response.body?.cancel().catch(() => undefined)
    fail('MODEL_CATALOG_TOO_LARGE', 502, 'The Provider model listing exceeds the size limit.')
  }
  const reader = response.body?.getReader()
  if (reader === undefined) fail('MODEL_CATALOG_INVALID', 502, 'The Provider model listing has no response body.')
  const chunks: Uint8Array[] = []
  let length = 0
  try {
    for (;;) {
      const part = await reader.read()
      if (part.done) break
      const bytes: unknown = part.value
      if (!(bytes instanceof Uint8Array)) fail('MODEL_CATALOG_INVALID', 502, 'The Provider returned an invalid response body.')
      length += bytes.byteLength
      if (length > MAX_CATALOG_BYTES) fail('MODEL_CATALOG_TOO_LARGE', 502, 'The Provider model listing exceeds the size limit.')
      chunks.push(bytes)
    }
  } catch (error) {
    if (error instanceof LensError) throw error
    signal?.throwIfAborted()
    fail('MODEL_CATALOG_UNAVAILABLE', 502, timeout.aborted ? 'The Provider model listing timed out.' : 'The Provider model listing could not be read.')
  } finally { await reader.cancel().catch(() => undefined) }
  let value: unknown
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, length))) }
  catch { fail('MODEL_CATALOG_INVALID', 502, 'The Provider model listing is not valid JSON.') }
  if (!isRecord(value) || !Array.isArray(value.data) || value.data.length > MAX_MODELS) {
    fail('MODEL_CATALOG_INVALID', 502, 'The Provider model listing has an invalid shape.')
  }
  const ids: string[] = []
  for (const item of value.data) {
    if (!isRecord(item) || typeof item.id !== 'string' || item.id.length === 0 || item.id.length > 512 || /\s/u.test(item.id)
      || Array.from(item.id).some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) {
      fail('MODEL_CATALOG_INVALID', 502, 'The Provider model listing contains an invalid model ID.')
    }
    ids.push(item.id)
  }
  if (new Set(ids).size !== ids.length) fail('MODEL_CATALOG_INVALID', 502, 'The Provider model listing contains duplicate model IDs.')
  return ids.sort()
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
