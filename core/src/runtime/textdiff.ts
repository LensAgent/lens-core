// Dependency-free line-based diff/patch, used to store pre-Call file state compactly (proportional
// to the size of the change, not the whole file) instead of a full copy. A patch reconstructs
// `before` when applied to the file's current ("after") content. No external diff library: this
// module only needs to handle plain UTF-8 text, and the rest of the codebase already avoids
// pulling in dependencies for small, self-contained algorithms (see the wildcard matcher in
// executor/src/main.ts and the Universal TEL tokenizer).
//
// Patches are opaque JSON strings. Callers must not construct or inspect them directly.

type Operation =
  | { readonly op: 'keep'; readonly count: number }
  | { readonly op: 'delete'; readonly count: number }
  | { readonly op: 'insert'; readonly lines: readonly string[] }

// Above this many (afterLines * beforeLines) cells, the LCS table would cost too much time/memory
// to compute; fall back to storing the full "before" content instead of a diff. 16M cells is
// roughly a 4000-line file diffed against another 4000-line file: ~64MB of transient Uint32Array
// storage and well under a second, which comfortably covers typical source files while still
// bounding the worst case (this is a plain O(N*M) LCS table, not the more involved O(N+M)-space
// Hirschberg algorithm real diff tools use).
const maxLcsCells = 16_000_000

export function createReversePatch(after: string, before: string): string {
  const afterLines = splitLines(after)
  const beforeLines = splitLines(before)
  if (afterLines.length * beforeLines.length > maxLcsCells) return JSON.stringify({ full: before })
  return JSON.stringify({ ops: diffLines(afterLines, beforeLines) })
}

export function applyReversePatch(patch: string, current: string): string {
  const parsed = parsePatch(patch)
  if ('full' in parsed) return parsed.full
  const currentLines = splitLines(current)
  let cursor = 0
  const result: string[] = []
  for (const operation of parsed.ops) {
    if (operation.op === 'insert') {
      result.push(...operation.lines)
      continue
    }
    const available = currentLines.length - cursor
    if (operation.count > available) throw new Error('The stored patch no longer applies to the current file content.')
    if (operation.op === 'keep') result.push(...currentLines.slice(cursor, cursor + operation.count))
    cursor += operation.count
  }
  if (cursor !== currentLines.length) throw new Error('The stored patch no longer applies to the current file content.')
  return joinLines(result)
}

function parsePatch(patch: string): { readonly full: string } | { readonly ops: readonly Operation[] } {
  let value: unknown
  try {
    value = JSON.parse(patch)
  } catch {
    throw new Error('The stored patch is not valid JSON.')
  }
  if (typeof value !== 'object' || value === null) throw new Error('The stored patch is invalid.')
  const record = value as Readonly<Record<string, unknown>>
  if (typeof record.full === 'string') return { full: record.full }
  if (Array.isArray(record.ops)) return { ops: record.ops.map(asOperation) }
  throw new Error('The stored patch is invalid.')
}

function asOperation(value: unknown): Operation {
  if (typeof value !== 'object' || value === null) throw new Error('The stored patch is invalid.')
  const record = value as Readonly<Record<string, unknown>>
  if (record.op === 'insert' && Array.isArray(record.lines) && record.lines.every((line) => typeof line === 'string')) {
    return { op: 'insert', lines: record.lines as readonly string[] }
  }
  if ((record.op === 'keep' || record.op === 'delete') && typeof record.count === 'number' && Number.isInteger(record.count) && record.count >= 0) {
    return { op: record.op, count: record.count }
  }
  throw new Error('The stored patch is invalid.')
}

// Plain split/join on '\n' round-trips exactly, including whether the text ends with a newline:
// a trailing newline produces a trailing empty string element ("foo\n".split('\n') -> ["foo",
// ""]), and joining puts it right back ("foo\n"). No special-casing needed for "" or missing
// trailing newlines.
function splitLines(text: string): readonly string[] {
  return text.split('\n')
}

function joinLines(lines: readonly string[]): string {
  return lines.join('\n')
}

// Classic LCS-based line diff: build the DP table of longest-common-subsequence lengths, then
// backtrack from the end to produce a minimal keep/delete/insert edit script from `a` to `b`.
function diffLines(a: readonly string[], b: readonly string[]): readonly Operation[] {
  const n = a.length
  const m = b.length
  const table: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1))
  for (let i = 1; i <= n; i += 1) {
    const row = table[i] as Uint32Array
    const previousRow = table[i - 1] as Uint32Array
    for (let j = 1; j <= m; j += 1) {
      row[j] = a[i - 1] === b[j - 1] ? (previousRow[j - 1] ?? 0) + 1 : Math.max(previousRow[j] ?? 0, row[j - 1] ?? 0)
    }
  }
  const reversed: Operation[] = []
  let i = n
  let j = m
  while (i > 0 && j > 0) {
    const row = table[i] as Uint32Array
    const previousRow = table[i - 1] as Uint32Array
    if (a[i - 1] === b[j - 1]) {
      reversed.push({ op: 'keep', count: 1 })
      i -= 1
      j -= 1
    } else if ((previousRow[j] ?? 0) >= (row[j - 1] ?? 0)) {
      reversed.push({ op: 'delete', count: 1 })
      i -= 1
    } else {
      reversed.push({ op: 'insert', lines: [b[j - 1] as string] })
      j -= 1
    }
  }
  while (i > 0) {
    reversed.push({ op: 'delete', count: 1 })
    i -= 1
  }
  while (j > 0) {
    reversed.push({ op: 'insert', lines: [b[j - 1] as string] })
    j -= 1
  }
  reversed.reverse()
  return merge(reversed)
}

// Combines consecutive operations of the same kind (keep/keep, delete/delete, insert/insert) so
// the serialized patch stays compact instead of one entry per line.
function merge(operations: readonly Operation[]): readonly Operation[] {
  const merged: Operation[] = []
  for (const operation of operations) {
    const last = merged[merged.length - 1]
    if (last !== undefined && last.op === operation.op && operation.op !== 'insert' && last.op !== 'insert') {
      merged[merged.length - 1] = { op: last.op, count: last.count + operation.count }
      continue
    }
    if (last !== undefined && last.op === 'insert' && operation.op === 'insert') {
      merged[merged.length - 1] = { op: 'insert', lines: [...last.lines, ...operation.lines] }
      continue
    }
    merged.push(operation)
  }
  return merged
}
