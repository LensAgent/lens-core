import { imageTokenEstimate } from './images.js'

export interface TokenEstimate {
  readonly expected: number
  readonly safe: number
  readonly estimated: true
  readonly version: 1
}

export function estimateTokens(value: string): TokenEstimate {
  let units = 0
  let asciiRun = 0
  const flush = (): void => {
    units += Math.ceil(asciiRun / 4)
    asciiRun = 0
  }
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0
    if (code <= 0x7f && /[a-zA-Z0-9_]/.test(character)) {
      asciiRun += 1
      continue
    }
    flush()
    if (/\s/u.test(character)) continue
    if (code >= 0x4e00 && code <= 0x9fff) units += 1
    else if (code > 0xffff) units += 2
    else units += 1
  }
  flush()
  const expected = Math.max(1, units)
  return { expected, safe: Math.ceil(expected * 1.25) + 8, estimated: true, version: 1 }
}

export function estimateRequest(value: unknown): TokenEstimate {
  const estimate = estimateTokens(JSON.stringify(value))
  const messages = (value as { messages?: readonly { images?: readonly unknown[] }[] } | null)?.messages
  const images = messages?.reduce((count, message) => count + (message.images?.length ?? 0), 0) ?? 0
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
  let high = value.length
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (estimateTokens(slice(middle)).expected <= limit) low = middle
    else high = middle - 1
  }
  return slice(low)
}
