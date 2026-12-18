import xterm from '@xterm/headless'
import { UnicodeGraphemesAddon } from '@xterm/addon-unicode-graphemes'
import { fail } from '../core/domain.js'
import type { ScreenshotOptions } from './terminal-screenshot.js'

export { terminalStream } from './terminal-stream.js'

function dimensions(columns: number, rows: number): void {
  if (!Number.isInteger(columns) || !Number.isInteger(rows) || columns < 2 || columns > 512 || rows < 2 || rows > 256) {
    fail('INVALID_TERMINAL_SIZE', 400, 'Terminal dimensions must be 2–512 columns and 2–256 rows.')
  }
}

/** Replay ordered raw output and resize events. Never send parser responses back to a live terminal. */
export class TerminalScreen {
  readonly #term: xterm.Terminal
  #cursorVisible = true

  constructor({ columns = 128, rows = 48, tty = false }: { columns?: number; rows?: number; tty?: boolean } = {}) {
    dimensions(columns, rows)
    this.#term = new xterm.Terminal({ cols: columns, rows, scrollback: 0, convertEol: !tty, allowProposedApi: true })
    this.#term.loadAddon(new UnicodeGraphemesAddon())
    // Cursor visibility isn't a public buffer attribute. Observe DECTCEM
    // without consuming the sequence or interfering with the built-in parser.
    for (const final of ['h', 'l']) {
      this.#term.parser.registerCsiHandler({ prefix: '?', final }, params => {
        if (params.includes(25)) this.#cursorVisible = final === 'h'
        return false
      })
    }
    this.#term.parser.registerEscHandler({ final: 'c' }, () => {
      this.#cursorVisible = true
      return false
    })
  }

  write(data: Uint8Array): Promise<void> {
    return new Promise(resolve => this.#term.write(data, resolve))
  }

  resize(columns: number, rows: number): void {
    dimensions(columns, rows)
    this.#term.resize(columns, rows)
  }

  screen(): string {
    const buffer = this.#term.buffer.active
    const cell = buffer.getNullCell()
    return Array.from({ length: this.#term.rows }, (_, row) => {
      const line = buffer.getLine(buffer.viewportY + row)
      let text = ''
      for (let col = 0; line && col < this.#term.cols; col++) {
        if (!line.getCell(col, cell) || !cell.getWidth()) continue
        text += cell.isInvisible() ? ' '.repeat(cell.getWidth()) : cell.getChars() || ' '
      }
      return text.trimEnd()
    }).join('\n')
  }

  async screenshot(options: ScreenshotOptions = {}): Promise<Buffer> {
    const { renderTerminal } = await import('./terminal-screenshot.js')
    return renderTerminal(this.#term, this.#cursorVisible, options)
  }

  dispose(): void { this.#term.dispose() }
}
