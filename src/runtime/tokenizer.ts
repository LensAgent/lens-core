import { imageTokenEstimate } from './images.js'
import type { ModelMessage as AiMessage } from 'ai'

export const tokenEstimateVersion = 3

export interface TokenEstimate {
  readonly expected: number
  readonly safe: number
  readonly estimated: true
  readonly version: typeof tokenEstimateVersion
}

function isWhitespaceCode(code: number): boolean {
  if (code === 32 || (code >= 9 && code <= 13)) return true
  if (code < 0xa0) return false
  return code === 0xa0 || code === 0x1680 || (code >= 0x2000 && code <= 0x200a)
    || code === 0x2028 || code === 0x2029 || code === 0x202f || code === 0x205f || code === 0x3000 || code === 0xfeff
}

export function estimateTokens(value: string): TokenEstimate {
  let units = 0
  let asciiRun = 0
  let whitespaceRun = 0
  const length = value.length
  for (let i = 0; i < length; i++) {
    const code = value.charCodeAt(i)
    // Fast path: ASCII word character [a-zA-Z0-9_]
    if ((code >= 97 && code <= 122) || (code >= 65 && code <= 90) || (code >= 48 && code <= 57) || code === 95) {
      if (whitespaceRun > 0) {
        units += (whitespaceRun + 3) >>> 2
        whitespaceRun = 0
      }
      asciiRun++
      continue
    }
    if (isWhitespaceCode(code)) {
      if (asciiRun > 0) {
        units += (asciiRun + 3) >>> 2
        asciiRun = 0
      }
      whitespaceRun++
      continue
    }
    if (whitespaceRun > 0) {
      units += (whitespaceRun + 3) >>> 2
      whitespaceRun = 0
    }
    if (asciiRun > 0) {
      units += (asciiRun + 3) >>> 2
      asciiRun = 0
    }
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < length) {
      const low = value.charCodeAt(i + 1)
      if (low >= 0xdc00 && low <= 0xdfff) {
        units += 2
        i++
        continue
      }
    }
    units += 1
  }
  if (asciiRun > 0) units += (asciiRun + 3) >>> 2
  if (whitespaceRun > 0) units += (whitespaceRun + 3) >>> 2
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
