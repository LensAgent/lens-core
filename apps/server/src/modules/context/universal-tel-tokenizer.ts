import type {
  TokenizerEstimate,
  TokenizerMode,
  TokenizerPort
} from './projection.js'

export const UNIVERSAL_TEL_TOKENIZER_ID = 'universal-tel'
export const UNIVERSAL_TEL_TOKENIZER_VERSION = '1'

type RunKind =
  | 'whitespace'
  | 'structured_whitespace'
  | 'han'
  | 'kana'
  | 'hangul'
  | 'latin'
  | 'digit'
  | 'punctuation'
  | 'code_punctuation'
  | 'url'
  | 'high_entropy'
  | 'emoji'
  | 'other'

interface Run {
  readonly start: number
  readonly end: number
  readonly kind: RunKind
  readonly expected: number
  readonly safe: number
}

const EXPECTED_WEIGHT: Readonly<Record<RunKind, number>> = Object.freeze({
  whitespace: 0,
  structured_whitespace: 0.25,
  han: 0.62,
  kana: 0.74,
  hangul: 0.74,
  latin: 0.27,
  digit: 0.34,
  punctuation: 0.5,
  code_punctuation: 0.55,
  url: 0.35,
  high_entropy: 0.5,
  emoji: 1.8,
  other: 1
})

const SAFE_WEIGHT: Readonly<Record<RunKind, number>> = Object.freeze({
  whitespace: 0,
  structured_whitespace: 0.5,
  han: 0.9,
  kana: 1,
  hangul: 1,
  latin: 0.35,
  digit: 0.4,
  punctuation: 0.8,
  code_punctuation: 0.8,
  url: 0.55,
  high_entropy: 0.7,
  emoji: 2.5,
  other: 1.25
})

const HAN = /^\p{Script=Han}$/u
const KANA = /^[\p{Script=Hiragana}\p{Script=Katakana}]$/u
const HANGUL = /^\p{Script=Hangul}$/u
const LATIN = /^\p{Script=Latin}$/u
const EMOJI = /^\p{Extended_Pictographic}$/u
const URL = /^(?:https?|ftp):\/\//iu
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu
const HEX = /^[0-9a-f]{16,}$/iu
const BASE64 = /^[A-Za-z0-9+/_=-]{24,}$/u

export const universalTelTokenizer: TokenizerPort = Object.freeze({
  id: UNIVERSAL_TEL_TOKENIZER_ID,
  version: UNIVERSAL_TEL_TOKENIZER_VERSION,
  available: true,
  reliable: false,
  estimateTokens,
  countTokens: (text: string, mode: TokenizerMode = 'safe') => {
    const estimate = estimateTokens(text)
    return estimate === null ? null : estimate[mode]
  },
  slice: (text: string, maxTokens: number, mode: TokenizerMode = 'safe') =>
    sliceByRuns(text, maxTokens, mode, false),
  sliceTail: (text: string, maxTokens: number, mode: TokenizerMode = 'safe') =>
    sliceByRuns(text, maxTokens, mode, true)
})

function estimateTokens(text: string): TokenizerEstimate {
  const characters = Array.from(text)
  if (characters.length === 0) {
    return {
      expected: 0,
      safe: 0,
      characters: 0,
      expectedTokensPerChar: 0,
      safeTokensPerChar: 0
    }
  }
  const runs = segmentRuns(characters)
  const expectedRaw = runs.reduce((total, run) => total + run.expected, 0)
  const safeRaw = runs.reduce((total, run) => total + run.safe, 0)
  return {
    expected: roundTokens(expectedRaw),
    safe: roundTokens(safeRaw),
    characters: characters.length,
    expectedTokensPerChar: expectedRaw / characters.length,
    safeTokensPerChar: safeRaw / characters.length
  }
}

function segmentRuns(characters: readonly string[]): readonly Run[] {
  const runs: Run[] = []
  let index = 0
  let asciiSpanStart = -1
  let asciiSpanEnd = -1
  let asciiSpecialEnd: number | null = null
  while (index < characters.length) {
    const character = characters[index]
    if (character === undefined) break
    if (isAsciiSpecialCharacter(character)) {
      if (index >= asciiSpanEnd) {
        asciiSpanStart = index
        asciiSpanEnd = consumeWhile(characters, index, isAsciiSpecialCharacter)
        asciiSpecialEnd = specialAsciiEnd(characters, index, asciiSpanEnd)
      }
    }
    if (index === asciiSpanStart && asciiSpecialEnd !== null) {
      const kind: RunKind = URL.test(characters.slice(index, asciiSpecialEnd).join(''))
        ? 'url'
        : 'high_entropy'
      runs.push(makeRun(index, asciiSpecialEnd, kind))
      index = asciiSpecialEnd
      continue
    }
    if (/\s/u.test(character)) {
      const end = consumeWhile(characters, index, (value) => /\s/u.test(value))
      const value = characters.slice(index, end).join('')
      runs.push(makeRun(index, end, /[\r\n\t]/u.test(value) || value.length > 1
        ? 'structured_whitespace'
        : 'whitespace'))
      index = end
      continue
    }
    if (isEmojiBase(character)) {
      const end = consumeEmojiRun(characters, index)
      runs.push(makeRun(index, end, 'emoji'))
      index = end
      continue
    }
    const kind = characterKind(character)
    const end = consumeWhile(characters, index, (value) => characterKind(value) === kind)
    runs.push(makeRun(index, end, kind))
    index = end
  }
  return runs
}

function specialAsciiEnd(
  characters: readonly string[],
  start: number,
  end: number
): number | null {
  if (end - start < 2) return null
  const value = characters.slice(start, end).join('')
  if (URL.test(value) || UUID.test(value) || HEX.test(value) || BASE64.test(value)) return end
  return null
}

function isAsciiSpecialCharacter(value: string): boolean {
  const code = value.codePointAt(0)
  return code !== undefined && code <= 0x7e && !/\s/u.test(value) && code >= 0x21
}

function characterKind(character: string): RunKind {
  if (/^[0-9]$/u.test(character)) return 'digit'
  if (HAN.test(character)) return 'han'
  if (KANA.test(character)) return 'kana'
  if (HANGUL.test(character)) return 'hangul'
  if (LATIN.test(character)) return 'latin'
  if (isCodePunctuation(character)) return 'code_punctuation'
  if (isAsciiPunctuation(character)) return 'punctuation'
  return 'other'
}

function isCodePunctuation(character: string): boolean {
  return /^[{}[\]();,:.=<>+*%!?|&^~\\/-]$/u.test(character)
}

function isAsciiPunctuation(character: string): boolean {
  const code = character.codePointAt(0)
  return code !== undefined && code >= 0x21 && code <= 0x7e
    && !/^[A-Za-z0-9_]$/u.test(character)
}

function isEmojiBase(character: string): boolean {
  return EMOJI.test(character)
}

function isEmojiContinuation(character: string): boolean {
  const code = character.codePointAt(0)
  return character === '\u200d'
    || (code !== undefined && ((code >= 0xfe00 && code <= 0xfe0f) || (code >= 0x1f3fb && code <= 0x1f3ff)))
}

function consumeEmojiRun(characters: readonly string[], start: number): number {
  let end = start + 1
  while (end < characters.length) {
    const continuation = characters[end]
    if (continuation === undefined) break
    if (isEmojiContinuation(continuation)) {
      end += 1
      continue
    }
    if (isEmojiBase(continuation) && characters[end - 1] === '\u200d') {
      end += 1
      continue
    }
    break
  }
  return end
}

function consumeWhile(
  characters: readonly string[],
  start: number,
  predicate: (value: string) => boolean
): number {
  let end = start
  while (end < characters.length) {
    const value = characters[end]
    if (value === undefined || !predicate(value)) break
    end += 1
  }
  return end
}

function makeRun(start: number, end: number, kind: RunKind): Run {
  const length = end - start
  const expected = kind === 'digit'
    ? Math.ceil(length / 3)
    : length * EXPECTED_WEIGHT[kind]
  const safe = kind === 'digit'
    ? Math.ceil(length * SAFE_WEIGHT[kind])
    : length * SAFE_WEIGHT[kind]
  return { start, end, kind, expected, safe }
}

function sliceByRuns(
  text: string,
  maxTokens: number,
  mode: TokenizerMode,
  tail: boolean
): { readonly text: string; readonly tokenCount: number } | null {
  if (!Number.isSafeInteger(maxTokens) || maxTokens < 0) return null
  const characters = Array.from(text)
  if (characters.length === 0) return { text: '', tokenCount: 0 }
  if (maxTokens === 0) return { text: '', tokenCount: 0 }
  const runs = segmentRuns(characters)
  const selected: string[] = []
  let remaining = maxTokens
  const orderedRuns = tail ? [...runs].reverse() : runs
  for (const run of orderedRuns) {
    const cost = run[mode]
    if (cost <= remaining) {
      const values = characters.slice(run.start, run.end)
      if (tail) selected.unshift(...values)
      else selected.push(...values)
      remaining -= cost
      continue
    }
    const values = characters.slice(run.start, run.end)
    const fit = fitRun(values, remaining, mode, tail)
    if (tail) selected.unshift(...fit)
    else selected.push(...fit)
    break
  }
  const value = selected.join('')
  return {
    text: value,
    tokenCount: universalTelTokenizer.countTokens(value, mode) ?? 0
  }
}

function fitRun(
  characters: readonly string[],
  remaining: number,
  mode: TokenizerMode,
  tail: boolean
): readonly string[] {
  if (remaining <= 0 || characters.length === 0) return []
  let low = 0
  let high = characters.length
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    const candidate = tail
      ? characters.slice(characters.length - middle)
      : characters.slice(0, middle)
    const estimate = estimateTokens(candidate.join(''))[mode]
    if (estimate <= remaining) low = middle
    else high = middle - 1
  }
  return tail
    ? characters.slice(characters.length - low)
    : characters.slice(0, low)
}

function roundTokens(value: number): number {
  return Math.max(0, Math.ceil(value))
}
