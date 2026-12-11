import { scanCompressedLines } from '../../src/store/compressed-log.ts'

export async function readCompressedLines(path, maximumBytes) {
  const lines = []
  let consumed = 0
  const state = await scanCompressedLines(path, (line, bytes) => {
    consumed += bytes + 1
    if (consumed > maximumBytes) throw new Error('Test log exceeds its fixture byte limit.')
    lines.push(line)
  }, maximumBytes)
  if (state.rawBytes > maximumBytes) throw new Error('Test log exceeds its fixture byte limit.')
  return { ...state, lines }
}
