import { createHash, randomUUID } from 'node:crypto'
import { canonicalize } from 'json-canonicalize'

export function now(): string {
  return new Date().toISOString()
}

export function createId(prefix: string): string {
  return `${prefix}:${randomUUID()}`
}

export function canonicalJson(value: unknown): string {
  return canonicalize(value)
}

export function digestBytes(value: string | Uint8Array): string {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`
}

export function digestJson(value: unknown): string {
  return digestBytes(canonicalJson(value))
}

export function utf8Length(value: string): number {
  return Buffer.byteLength(value, 'utf8')
}

export function encodeCursor(value: unknown): string {
  return Buffer.from(canonicalJson(value), 'utf8').toString('base64url')
}

export function decodeCursor(cursor: string): unknown {
  const value: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
  return value
}

export function parseJsonObject(value: string | null): Readonly<Record<string, unknown>> | null {
  if (value === null) return null
  const parsed: unknown = JSON.parse(value)
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
    ? (parsed as Readonly<Record<string, unknown>>)
    : null
}

export function parseStringArray(value: string): readonly string[] {
  const parsed: unknown = JSON.parse(value)
  if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === 'string')) {
    throw new TypeError('Expected a JSON string array.')
  }
  return parsed
}

export function containsAsciiControl(value: string, includeSpace = false): boolean {
  const maximum = includeSpace ? 0x20 : 0x1f
  for (const character of value) {
    const code = character.charCodeAt(0)
    if (code <= maximum || code === 0x7f) return true
  }
  return false
}
