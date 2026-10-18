import { Type, type ObjectOptions, type Static, type StringOptions, type TProperties, type TSchema } from '@sinclair/typebox'
import type { CapabilityInvocation, CapabilityOutput, Json } from '../core/domain.js'

export { Type, type Static } from '@sinclair/typebox'

/** Tool parameter objects are closed; dictionaries opt into a value schema explicitly. */
export function ToolObject<P extends TProperties>(properties: P, options: ObjectOptions = {}) {
  return Type.Object(properties, { additionalProperties: false, ...options })
}

export function StringEnum<const V extends readonly string[]>(values: V, options: StringOptions = {}) {
  return Type.Unsafe<V[number]>({ ...options, type: 'string', enum: [...values] })
}

export const JsonValue = Type.Unsafe<Json>({ description: 'An arbitrary JSON value.' })
export const JsonObject = Type.Unsafe<Record<string, Json>>({ type: 'object', additionalProperties: true })

/** Business data is validated before result capture, truncation, and Artifact persistence. */
export function structuredOutput(content: Json, metadata: Omit<CapabilityOutput, 'content' | 'contentFormat'> = {}): CapabilityOutput {
  return { ...metadata, contentFormat: 'structured', content: { structured_content: content } }
}

/** Registry validation establishes this discriminated argument type before adapter dispatch. */
export type ToolInvocation<S extends Readonly<Record<string, TSchema>>> = Omit<CapabilityInvocation, 'capabilityId' | 'arguments'> & {
  [K in keyof S & string]: { readonly capabilityId: K; readonly arguments: Static<S[K]> }
}[keyof S & string]
