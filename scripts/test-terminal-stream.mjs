import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { test } from 'node:test'
import { terminalStream } from '../src/runtime/terminal-stream.ts'

test('terminal stream strips CSI, OSC, DCS and control bytes without removing text or CR updates', () => {
  const data = Buffer.from('\x1b]0;title\x07\x1b[31m出错\x1b[0m\r\n\x1bPprivate\x1b\\\x1b]8;;url\x1b\\link\x1b]8;;\x1b\\\nA😀\bB\rC\rD')
  assert.equal(terminalStream(data, false), '出错\nlink\nAB\nC\nD')
})

test('compact folds only recognized consecutive progress or successful tasks', () => {
  const text = [
    'Compiling a v1.0.0', 'Compiling b v1.2.3',
    'Compiling c v1.2.3: failed', 'warning: retry', 'warning: retry', '',
    'Downloading 0%', 'Downloading 10%', 'Downloading 11% (network timeout)',
    'test a ... ok', 'test b ... ok', 'test c ... FAILED', ''
  ].join('\n')
  assert.equal(terminalStream(Buffer.from(text), false), text)
  assert.equal(terminalStream(Buffer.from(text)), [
    '[2 crates compiled]', 'Compiling c v1.2.3: failed', 'warning: retry [×2]', '',
    'Downloading 10%', 'Downloading 11% (network timeout)', '[2 tests passed]', 'test c ... FAILED', ''
  ].join('\n'))
})
