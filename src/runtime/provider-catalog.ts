import { resolveSecret } from '../config/runtime.js'
import type { HarnessConfig } from '../config/schema.js'
import { fail } from '../core/domain.js'
import { readCatalogJson } from './catalog-http.js'

type Provider = HarnessConfig['providers'][string]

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
  const isOfficialOpenAi = provider.options.baseURL === undefined || url.origin === 'https://api.openai.com'
  const credential = resolveSecret(provider.options.apiKey) ?? (provider.adapter === '@ai-sdk/openai' && isOfficialOpenAi ? process.env.OPENAI_API_KEY : undefined)
  if (credential !== undefined && credential.length > 0) headers.set('authorization', `Bearer ${credential}`)
  if (provider.adapter === '@ai-sdk/openai' && !headers.has('authorization')) fail('MODEL_CREDENTIAL_MISSING', 503, 'The Provider credential is not configured.')
  const value = await readCatalogJson(url, headers, signal, fetcher)
  if (!isRecord(value) || !Array.isArray(value.data)) {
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
