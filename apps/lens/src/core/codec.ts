import { createHash, randomUUID } from 'node:crypto'
import { canonicalize } from 'json-canonicalize'
import { fail, type Json } from './domain.js'

export function id(kind: string): string {
  return `${kind}_${randomUUID()}`
}

export function now(): string {
  return new Date().toISOString()
}

export function digest(value: Json): string {
  return createHash('sha256').update(canonicalize(value)).digest('hex')
}

export function json(value: Json): string {
  return JSON.stringify(value)
}

export function parseJson(value: string | null): Json | null {
  return value === null ? null : JSON.parse(value) as Json
}

export function jsonValue(value: unknown): Json {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (Array.isArray(value)) return value.map(jsonValue)
  if (typeof value === 'object') {
    const result: Record<string, Json> = {}
    for (const [key, entry] of Object.entries(value)) result[key] = jsonValue(entry)
    return result
  }
  fail('INVALID_INPUT', 400, 'The value must be JSON.')
}

export function record(value: unknown, field = 'body'): Readonly<Record<string, unknown>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail('INVALID_INPUT', 400, `${field} must be an object.`)
  }
  return value as Readonly<Record<string, unknown>>
}

export function text(value: unknown, field: string, maximum = 1_048_576): string {
  if (typeof value !== 'string' || value.length === 0 || Buffer.byteLength(value) > maximum) {
    fail('INVALID_INPUT', 400, `${field} must be a non-empty string.`)
  }
  return value
}

export function optionalText(value: unknown, field: string, maximum = 1_048_576): string | undefined {
  return value === undefined ? undefined : text(value, field, maximum)
}

export function integer(value: unknown, field: string, minimum = 0): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum) {
    fail('INVALID_INPUT', 400, `${field} must be an integer greater than or equal to ${minimum}.`)
  }
  return value
}

export function expectedRevision(value: unknown): number {
  return integer(value, 'expected_revision')
}

export function boolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') fail('INVALID_INPUT', 400, `${field} must be a boolean.`)
  return value
}

export function nullable(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') return value
  fail('DATABASE_CORRUPT', 503, 'A stored value has an invalid type.')
}
