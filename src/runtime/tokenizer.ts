import { imageTokenEstimate } from './images.js'
import type { ModelMessage as AiMessage } from 'ai'

export const tokenEstimateVersion = 3

export interface TokenEstimate {
  readonly expected: number
  readonly safe: number
  readonly estimated: true
  readonly version: typeof tokenEstimateVersion
}

export function estimateTokens(value: string): TokenEstimate {
  let units = 0
  let asciiRun = 0
  let whitespaceRun = 0
  const flush = (): void => {
    units += Math.ceil(asciiRun / 4)
    asciiRun = 0
  }
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0
    if (/\s/u.test(character)) {
      flush()
      whitespaceRun += 1
      continue
    }
    units += Math.ceil(whitespaceRun / 4)
    whitespaceRun = 0
    if (code <= 0x7f && /[a-zA-Z0-9_]/.test(character)) {
      asciiRun += 1
      continue
    }
    flush()
    if (code >= 0x4e00 && code <= 0x9fff) units += 1
    else if (code > 0xffff) units += 2
    else units += 1
  }
  flush()
  units += Math.ceil(whitespaceRun / 4)
  const expected = Math.max(1, units)
  return { expected, safe: Math.ceil(expected * 1.25) + 8, estimated: true, version: tokenEstimateVersion }
}

export function estimateRequest(value: { readonly messages: readonly AiMessage[] }): TokenEstimate {
  const estimate = estimateTokens(JSON.stringify(value))
  const images = value.messages.reduce((count, message) => count + (message.role === 'user' && Array.isArray(message.content)
    ? message.content.filter(part => part.type === 'image').length : 0), 0)
  return { ...estimate, expected: estimate.expected + images * imageTokenEstimate, safe: estimate.safe + images * imageTokenEstimate * 2 }
}

/** Longest Unicode-safe prefix/suffix within the existing estimator's expected-token budget. */
export function tokenSlice(value: string, limit: number, fromEnd: boolean): string {
  const slice = (length: number): string => {
    let boundary = fromEnd ? value.length - length : length
    const before = value.charCodeAt(boundary - 1)
    const after = value.charCodeAt(boundary)
    if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) boundary += fromEnd ? 1 : -1
    return fromEnd ? value.slice(boundary) : value.slice(0, boundary)
  }
  let low = 0
  // Four UTF-16 units per token is the estimator's most compact case.
  // One extra unit permits the boundary adjustment for a surrogate pair.
  let high = Math.min(value.length, Math.max(0, limit) * 4 + 1)
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (estimateTokens(slice(middle)).expected <= limit) low = middle
    else high = middle - 1
  }
  return slice(low)
}
