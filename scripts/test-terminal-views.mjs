import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { test } from 'node:test'
import { createCanvas, loadImage } from '@napi-rs/canvas'
import { TerminalScreen } from '../src/runtime/terminal-views.ts'

test('screen replays split UTF-8, resize, cursor moves, line erasure, and the alternate screen', async t => {
  const term = new TerminalScreen({ tty: true, columns: 8, rows: 3 })
  t.after(() => term.dispose())
  await term.write(Buffer.from('old\r\x1b[Kmain'))
  term.resize(12, 4)
  const data = Buffer.from('\x1b[?1049h\x1b[H中文\x1b[2;3Hcafe\u0301')
  for (const byte of data) await term.write(Uint8Array.of(byte))
  assert.equal(term.screen(), '中文\n  cafe\u0301\n\n')
  await term.write(Buffer.from('\x1b[?1049l'))
  assert.equal(term.screen(), 'main\n\n\n')
  await term.write(Buffer.from('\x1b[2;1H\x1b[8m中hidden\x1b[0m.'))
  assert.equal(term.screen(), 'main\n        .\n\n')
})

test('headless PNG uses the bundled 12pt Unifont, truecolor, hidden cursor and adjustable scale', async t => {
  const term = new TerminalScreen()
  t.after(() => term.dispose())
  await term.write(Buffer.from('\x1b[?25l\x1b[48;2;12;34;56m \x1b[0m\n中'))
  const png = await term.screenshot()
  const image = await loadImage(png)
  assert.equal(image.width, 128 * 8)
  assert.equal(image.height, 48 * 16)
  const canvas = createCanvas(image.width, image.height)
  const ctx = canvas.getContext('2d')
  ctx.drawImage(image, 0, 0)
  const pixel = (x, y) => Array.from(ctx.getImageData(x, y, 1, 1).data)
  assert.deepEqual(pixel(1, 1), [12, 34, 56, 255])
  assert.deepEqual(pixel(16, 16), pixel(40, 40))
  assert.ok(ctx.getImageData(0, 16, 16, 16).data.some((v, i) => i % 4 === 0 && v > 100))
  const small = await loadImage(await term.screenshot({ scale: 0.5 }))
  assert.equal(small.width, image.width / 2)
  assert.equal(term.screen().split('\n')[1], '中')
  term.resize(512, 256)
  await assert.rejects(term.screenshot({ font_size_pt: 36, scale: 2 }), { code: 'TERMINAL_SCREENSHOT_TOO_LARGE' })
})
