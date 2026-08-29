// Internet search — best-effort, requires a real provider API key.
// Currently supports Brave Search (https://api.search.brave.com) since it
// has a simple single-header REST API well suited to a minimal integration.
// No key is bundled or hardcoded; SEARCH_API_KEY must be supplied at deploy
// time. Without it, search() throws a clear "not configured" error rather
// than silently returning empty results.

export interface SearchResultItem {
  readonly title: string
  readonly url: string
  readonly snippet: string
}

export class SearchNotConfiguredError extends Error {
  constructor() {
    super('Internet search is not configured (missing SEARCH_API_KEY).')
    this.name = 'SearchNotConfiguredError'
  }
}

export async function search(query: string, maxResults: number): Promise<{
  readonly results: readonly SearchResultItem[]
  readonly provider: string
}> {
  const apiKey = process.env.SEARCH_API_KEY
  if (apiKey === undefined || apiKey.length === 0) {
    throw new SearchNotConfiguredError()
  }
  const url = new URL('https://api.search.brave.com/res/v1/web/search')
  url.searchParams.set('q', query)
  url.searchParams.set('count', String(Math.min(Math.max(maxResults, 1), 20)))
  const response = await fetch(url, {
    headers: { Accept: 'application/json', 'X-Subscription-Token': apiKey }
  })
  if (!response.ok) {
    throw new Error(`Search provider returned HTTP ${response.status}.`)
  }
  const body = await response.json() as {
    readonly web?: { readonly results?: readonly { readonly title?: string; readonly url?: string; readonly description?: string }[] }
  }
  const results = (body.web?.results ?? []).slice(0, maxResults).map((item) => ({
    title: item.title ?? '',
    url: item.url ?? '',
    snippet: item.description ?? ''
  }))
  return { results, provider: 'brave' }
}
