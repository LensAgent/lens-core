import { digest } from '../core/codec.js'

/** Stable across requests and tool discovery; keep internal capability IDs untouched. */
export function providerToolName(id: string): string {
  // Anthropic reserves web_search for its server tool, even when both paths are enabled.
  if (id === 'web_search') return 'lens__web_search'
  if (/^[a-zA-Z0-9_-]{1,64}$/.test(id) && !id.startsWith('lens__')) return id
  // Hash the JSON string encoding so distinct lone surrogates remain distinct too.
  return `lens__${digest(id).slice(0, 48)}`
}
