// Preserve the order of printable runs. Unlike the screen, a stream retains
// the text replaced by a carriage return, even with compaction disabled.
function plainText(text: string): string {
  let state: 'text' | 'esc' | 'escIntermediate' | 'csi' | 'osc' | 'string' | 'st' = 'text'
  const output: string[] = []
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0
    if (character === '\x18' || character === '\x1a' || character === '\x9c') {
      state = 'text'
    } else if (state === 'osc' || state === 'string') {
      if (character === '\x07' && state === 'osc') state = 'text'
      else if (character === '\x1b') state = 'st'
    } else if (state === 'st' && character === '\\') state = 'text'
    else if (character === '\x1b') state = 'esc'
    else if (character === '\x9b') state = 'csi'
    else if (character === '\x9d') state = 'osc'
    else if ('\x90\x98\x9e\x9f'.includes(character)) state = 'string'
    else if (state === 'esc' || state === 'st') {
      if (character === '[') state = 'csi'
      else if (character === ']') state = 'osc'
      else if ('PX^_'.includes(character)) state = 'string'
      else state = code >= 32 && code <= 47 ? 'escIntermediate' : 'text'
    } else if (state === 'escIntermediate') {
      if (code >= 48) state = 'text'
    } else if (state === 'csi') {
      if (code >= 64 && code <= 126) state = 'text'
    } else if (character === '\b') {
      if (output.length && output.at(-1) !== '\n' && output.at(-1) !== '\r') output.pop()
    } else if (code >= 160 || (code >= 32 && code < 127) || '\r\n\t'.includes(character)) output.push(character)
  }
  return output.join('').replace(/\r\n?/gu, '\n')
}

function group(line: string): string | undefined {
  // Only collapse known success/progress formats. Keep arbitrary diagnostics
  // and unrecognized variants verbatim, even in the middle of a progress run.
  if (/^\s*Compiling [\w-]+ v[\w.+-]+(?: \([^)]+\))?$/u.test(line)) return 'crates compiled'
  if (/^test \S+ \.\.\. ok$/u.test(line)) return 'tests passed'
  if (/^> Task :[\w:.-]+ (?:UP-TO-DATE|FROM-CACHE)$/u.test(line)) return 'Gradle tasks cached'
  if (/^Progress: resolved \d+, reused \d+, downloaded \d+, added \d+(?:, done)?$/u.test(line)) return 'pnpm'
  return /^(Receiving objects|Resolving deltas|Counting objects|Compressing objects|Writing objects):\s*\d+%\s+\(\d+\/\d+\)(?:, done\.)?$/u.exec(line)?.[1]
    ?? /^(Downloading|Uploading|Progress|Building):?\s+\d+(?:\.\d+)?%$/iu.exec(line)?.[1]
}

function compactLines(text: string): string {
  const lines = text.split('\n')
  const output: string[] = []
  for (let i = 0; i < lines.length;) {
    const line = lines[i] ?? ''
    const kind = group(line)
    let end = i + 1
    while (end < lines.length && (lines[end] === line || (kind && group(lines[end] ?? '') === kind))) end++
    const count = end - i
    if (count === 1 || !line) output.push(line)
    else if (kind === 'crates compiled' || kind === 'tests passed' || kind === 'Gradle tasks cached') output.push(`[${count} ${kind}]`)
    else if (kind) output.push(lines[end - 1] ?? '')
    else output.push(`${line} [×${count}]`)
    i = end
  }
  return output.join('\n')
}

export function terminalStream(data: Uint8Array, compact = true): string {
  const text = plainText(new TextDecoder().decode(data))
  return compact ? compactLines(text) : text
}
