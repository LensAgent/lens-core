import { randomUUID } from 'node:crypto'
import { fail, type Json } from './domain.js'

export function id(kind: string): string {
  return `${kind}:${randomUUID()}`
}

export function now(): string {
  return new Date().toISOString()
}

export function json(value: Json): string {
  return JSON.stringify(value)
}

export function parseJson(value: string | null): Json | null {
  if (value === null) return null
  return JSON.parse(value) as Json
}

export function text(value: unknown, field: string, maximum = 1_048_576): string {
  if (typeof value !== 'string' || value.length === 0 || Buffer.byteLength(value, 'utf8') > maximum) {
    fail('INVALID_INPUT', 400, `${field} must be a non-empty string.`)
  }
  return value
}

export function optionalText(value: unknown, field: string, maximum = 1_048_576): string | undefined {
  if (value === undefined) return undefined
  return text(value, field, maximum)
}

export function record(value: unknown, field: string): Readonly<Record<string, unknown>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail('INVALID_INPUT', 400, `${field} must be an object.`)
  }
  return value as Readonly<Record<string, unknown>>
}

export function expectedRevision(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    fail('INVALID_REVISION', 400, 'expectedRevision must be a non-negative integer.')
  }
  return value
}
