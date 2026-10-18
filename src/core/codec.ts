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

/** Project a structured tool envelope for business-data consumers; retain legacy and multipart bodies. */
export function toolResultData(content: Json): Json {
  if (typeof content === 'object' && content !== null && !Array.isArray(content)) {
    const value = content as Readonly<Record<string, Json>>
    if (Object.keys(value).length === 1 && value.structured_content !== undefined) return value.structured_content
  }
  return content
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

/**
 * Tool-call arguments, always as an object.
 *
 * A Provider is entitled to hand back the arguments as a raw JSON string rather than a parsed object,
 * and it does exactly that when the model calls a tool that was not in the request's schema manifest --
 * there is nothing to parse against, so the text passes through. Stored verbatim, that string then
 * replays as `toolUse.input`, which Bedrock rejects: "The format of the value at
 * messages.N.content.0.toolUse.input is invalid. Provide a json object for the field and try again."
 *
 * The damage is that it is permanent. The bad block sits in the Context, so every later request in that
 * Session is rejected before the model is reached, and Retry cannot help because the poison is in the
 * history rather than in the attempt. Normalising here is what keeps one malformed tool call from
 * ending a conversation.
 *
 * An empty or unparseable value becomes `{}` rather than a failure: the Call itself will be rejected on
 * its own arguments by the Capability's schema, which reports something the reader can act on, whereas
 * a corrupt Context reports nothing and cannot be recovered.
 */
export function toolArguments(value: unknown): Json {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed.length === 0) return {}
    try {
      const parsed: unknown = JSON.parse(trimmed)
      return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? jsonValue(parsed) : {}
    } catch {
      return {}
    }
  }
  if (value === undefined || value === null) return {}
  const normalized = jsonValue(value)
  return typeof normalized === 'object' && normalized !== null && !Array.isArray(normalized) ? normalized : {}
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
