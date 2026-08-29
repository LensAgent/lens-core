import { Ajv, type ValidateFunction } from 'ajv'
import { Ajv2020 } from 'ajv/dist/2020.js'
import { lensError } from '../../../../packages/contracts/src/index.js'
import { digestJson } from './codec.js'

const draft7 = new Ajv({
  allErrors: true,
  strict: false,
  validateFormats: false
})
const draft2020 = new Ajv2020({
  allErrors: true,
  strict: false,
  validateFormats: false
})
const validators = new Map<string, ValidateFunction>()

export function compileJsonSchema(schema: unknown): ValidateFunction {
  if (!isRecord(schema)) throw new TypeError('A JSON Schema must be an object.')
  const key = digestJson(schema)
  const cached = validators.get(key)
  if (cached !== undefined) return cached
  const declaredDialect = schema.$schema
  if (declaredDialect !== undefined && typeof declaredDialect !== 'string') {
    throw lensError('MCP_PROTOCOL_ERROR', 'The MCP server returned an invalid JSON Schema dialect.', 502)
  }
  const engine = declaredDialect === undefined || declaredDialect.includes('2020-12')
    ? draft2020
    : declaredDialect.includes('draft-07')
      ? draft7
      : null
  if (engine === null) {
    throw lensError('MCP_PROTOCOL_ERROR', 'The MCP server returned an unsupported JSON Schema dialect.', 502)
  }
  let validate: ValidateFunction
  try {
    validate = engine.compile(schema)
  } catch (cause) {
    throw lensError('MCP_PROTOCOL_ERROR', 'The MCP server returned an invalid JSON Schema.', 502, { cause })
  }
  validators.set(key, validate)
  return validate
}

export function assertJsonSchemaValue(schema: unknown, value: unknown): void {
  let validate: ValidateFunction
  try {
    validate = compileJsonSchema(schema)
  } catch (error) {
    if (error instanceof TypeError) {
      throw lensError('CALL_ARGUMENTS_INVALID', 'The Capability JSON Schema is invalid.', 422, { cause: error })
    }
    throw error
  }
  if (validate(value)) return
  throw lensError('CALL_ARGUMENTS_INVALID', 'Call arguments do not match the Capability JSON Schema.', 422, {
    details: { error_count: validate.errors?.length ?? 0 }
  })
}

export function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
