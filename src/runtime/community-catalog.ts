import { fail } from '../core/domain.js'
import { readCatalogJson } from './catalog-http.js'

export interface CommunityModelMetadata {
  readonly model_id: string
  readonly context_window_tokens: number
  readonly source_updated_at: string | null
}

export async function readCommunityModelCatalog(providerId: string, signal?: AbortSignal, fetcher: typeof fetch = fetch): Promise<readonly CommunityModelMetadata[]> {
  if (!/^[a-z0-9][a-z0-9._-]{0,127}$/u.test(providerId)) fail('MODEL_CATALOG_PROVIDER_INVALID', 400, 'The community Provider ID is invalid.')
  const value = await readCatalogJson(new URL('https://models.dev/api.json'), new Headers(), 16 * 1024 * 1024, signal, fetcher)
  if (!isRecord(value) || !Object.hasOwn(value, providerId)) fail('MODEL_CATALOG_PROVIDER_NOT_FOUND', 404, 'The selected community Provider was not found.')
  const provider = value[providerId]
  if (!isRecord(provider) || !isRecord(provider.models)) fail('MODEL_CATALOG_INVALID', 502, 'The community Provider listing is invalid.')
  const entries = Object.entries(provider.models)
  if (entries.length > 10000) fail('MODEL_CATALOG_TOO_LARGE', 502, 'The community Provider has too many models.')
  const models: CommunityModelMetadata[] = []
  for (const [id, item] of entries) {
    if (!id || id.length > 512 || /\s/u.test(id) || Array.from(id).some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
      || !isRecord(item) || (item.id !== undefined && item.id !== id)) continue
    const limit = isRecord(item.limit) ? item.limit.context : undefined
    if (!Number.isSafeInteger(limit) || Number(limit) < 1) continue
    const updated = typeof item.last_updated === 'string' && item.last_updated.length <= 64 ? item.last_updated : null
    models.push({ model_id: id, context_window_tokens: Number(limit), source_updated_at: updated })
  }
  return models.sort((left, right) => left.model_id < right.model_id ? -1 : left.model_id > right.model_id ? 1 : 0)
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
