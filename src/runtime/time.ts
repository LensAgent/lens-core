import { setTimeout } from 'node:timers/promises'

// These tools own their deadline and never yield a background receipt.
export function isWaitTool(id: unknown): boolean {
  return id === 'wait_tools' || id === 'wait_agents'
}

export function systemTime() {
  const unix_ms = Date.now()
  const date = new Date(unix_ms)
  const offset = -date.getTimezoneOffset()
  const pad = (value: number): string => String(value).padStart(2, '0')
  const local = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
    + `${offset < 0 ? '-' : '+'}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`
  return { unix_ms, utc: date.toISOString().replace(/\.\d{3}Z$/u, 'Z'), local }
}

export async function sleepMilliseconds(milliseconds: number, signal: AbortSignal) {
  signal.throwIfAborted()
  const started_at_unix_ms = Date.now()
  if (milliseconds > 0) await setTimeout(milliseconds, undefined, { signal })
  signal.throwIfAborted()
  return { started_at_unix_ms, ended_at_unix_ms: Date.now() }
}
