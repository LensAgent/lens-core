import { createCanvas, GlobalFonts } from '@napi-rs/canvas'
import { fileURLToPath } from 'node:url'
import { fail } from '../core/domain.js'
import type { Terminal } from '@xterm/headless'

export interface ScreenshotOptions {
  readonly font?: string
  readonly font_size_pt?: number
  readonly scale?: number
}

const defaultFont = 'GNU Unifont'
const background = '#101216'
const foreground = '#e5e5e5'
const ansi = [
  '#000000', '#cd0000', '#00cd00', '#cdcd00', '#0000ee', '#cd00cd', '#00cdcd', '#e5e5e5',
  '#7f7f7f', '#ff0000', '#00ff00', '#ffff00', '#5c5cff', '#ff00ff', '#00ffff', '#ffffff'
]

function color(value: number, rgb: boolean, fallback: string): string {
  if (rgb) return `#${value.toString(16).padStart(6, '0')}`
  if (value < 16) return ansi[value] ?? fallback
  if (value >= 232) {
    const gray = 8 + (value - 232) * 10
    return `rgb(${gray},${gray},${gray})`
  }
  const component = (divisor: number) => {
    const part = Math.floor((value - 16) / divisor) % 6
    return part === 0 ? 0 : 55 + 40 * part
  }
  return `rgb(${component(36)},${component(6)},${component(1)})`
}

function fontMetrics(font: string, points: number, scale: number) {
  if (!GlobalFonts.has(defaultFont)) {
    const path = fileURLToPath(import.meta.resolve('@fontpkg/unifont/unifont-15.0.01.ttf'))
    if (!GlobalFonts.registerFromPath(path, defaultFont)) fail('TERMINAL_FONT_FAILED', 500, 'Cannot load GNU Unifont.')
  }
  if (!GlobalFonts.has(font)) fail('TERMINAL_FONT_UNAVAILABLE', 400, 'The configured terminal font is not installed.')
  const em = points * (96 / 72) * scale
  const css = `${em}px "${font}", "${defaultFont}"`
  const probe = createCanvas(1, 1).getContext('2d')
  probe.font = css
  const metrics = probe.measureText('M')
  const baseline = Math.ceil(metrics.fontBoundingBoxAscent)
  return {
    css, baseline,
    width: Math.max(1, Math.ceil(metrics.width)),
    height: Math.ceil(Math.max(em, baseline + metrics.fontBoundingBoxDescent))
  }
}

export function renderTerminal(term: Terminal, cursor: boolean,
  { font = defaultFont, font_size_pt: points = 12, scale = 1 }: ScreenshotOptions): Promise<Buffer> {
  if (!(points >= 6 && points <= 36 && scale >= 0.25 && scale <= 2)) {
    fail('INVALID_TERMINAL_SCALE', 400, 'Font size must be 6–36 pt and scale must be 0.25–2.')
  }
  const { css, width, height, baseline } = fontMetrics(font, points, scale)
  const w = term.cols * width
  const h = term.rows * height
  if (w > 16384 || h > 16384 || w * h > 16777216) {
    fail('TERMINAL_SCREENSHOT_TOO_LARGE', 400, 'Use a smaller screenshot scale or terminal size.')
  }
  const canvas = createCanvas(w, h)
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = background
  ctx.fillRect(0, 0, w, h)
  const buffer = term.buffer.active
  const cell = buffer.getNullCell()
  for (let row = 0; row < term.rows; row++) {
    const line = buffer.getLine(buffer.viewportY + row)
    if (!line) continue
    for (let column = 0; column < term.cols; column++) {
      if (!line.getCell(column, cell) || !cell.getWidth()) continue
      const x = column * width
      const y = row * height
      const span = width * cell.getWidth()
      let fg = cell.isFgDefault() ? foreground : color(cell.getFgColor(), cell.isFgRGB(), foreground)
      let bg = cell.isBgDefault() ? background : color(cell.getBgColor(), cell.isBgRGB(), background)
      const selected = cursor && row === buffer.cursorY && column === Math.min(term.cols - 1, buffer.cursorX)
      if (Boolean(cell.isInverse()) !== selected) [fg, bg] = [bg, fg]
      if (bg !== background) {
        ctx.fillStyle = bg
        ctx.fillRect(x, y, span, height)
      }
      if (cell.isInvisible()) continue
      ctx.fillStyle = fg
      ctx.globalAlpha = cell.isDim() ? 0.55 : 1
      if (cell.getChars()) {
        ctx.font = `${cell.isItalic() ? 'italic ' : ''}${cell.isBold() ? 'bold ' : ''}${css}`
        ctx.fillText(cell.getChars(), x, y + baseline, span)
      }
      if (cell.isUnderline()) ctx.fillRect(x, y + height - 1, span, 1)
      if (cell.isOverline()) ctx.fillRect(x, y, span, 1)
      if (cell.isStrikethrough()) ctx.fillRect(x, y + Math.floor(height / 2), span, 1)
      ctx.globalAlpha = 1
    }
  }
  return canvas.encode('png')
}
