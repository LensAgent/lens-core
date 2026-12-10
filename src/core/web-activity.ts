import type { ModelResponse } from '../contracts/model.js'

/** Display evidence is separate from opaque provider protocol state. */
export function webActivity(response: ModelResponse | undefined) {
  if (response === undefined) return { searches: [], sources: [] }
  const sources = new Map<string, { source_id: string; url: string; title: string }>()
  const add = (url: string, title: string, id: string): void => {
    try {
      const parsed = new URL(url)
      if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username !== '' || parsed.password !== '') return
      if (!sources.has(parsed.href)) sources.set(parsed.href, { source_id: id, url: parsed.href, title })
    } catch { /* Invalid external source URLs are not rendered as links. */ }
  }
  for (const source of response.sources ?? []) add(source.url, source.title, source.id)
  const searches = response.content.flatMap(part => {
    if (part.type !== 'tool-call' || part.providerExecuted !== true || part.toolName !== 'native_web_search') return []
    const result = response.content.find(candidate => candidate.type === 'tool-result' && candidate.toolCallId === part.toolCallId)
    const output = result?.type === 'tool-result' ? result.output : undefined
    let resultQuery: string | null = null
    if (output?.type === 'json' && typeof output.value === 'object' && output.value !== null && !Array.isArray(output.value)) {
      const entries = output.value.sources
      const action = output.value.action
      if (typeof action === 'object' && action !== null && !Array.isArray(action)) {
        if (typeof action.query === 'string') resultQuery = action.query
        else if (Array.isArray(action.queries)) resultQuery = action.queries.filter((value): value is string => typeof value === 'string').join('; ') || null
      }
      if (Array.isArray(entries)) for (const [index, entry] of entries.entries()) {
        if (typeof entry === 'object' && entry !== null && 'url' in entry && typeof entry.url === 'string') add(entry.url, entry.url, `${part.toolCallId}:${index}`)
      }
    }
    const input = part.input as { query?: unknown } | null | undefined
    return [{ call_id: part.toolCallId, mode: 'native' as const, query: typeof input?.query === 'string' ? input.query : resultQuery,
      status: output === undefined ? 'incomplete' : output.type === 'error-json' || output.type === 'error-text' ? 'failed' : 'completed' }]
  })
  return { searches, sources: [...sources.values()] }
}
