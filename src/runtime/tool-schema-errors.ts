import type { ErrorObject } from 'ajv'
import { jsonValue } from '../core/codec.js'
import { fail, LensError, type Json } from '../core/domain.js'

export function failToolSchema(capabilityId: string, phase: 'input' | 'output', errors: readonly ErrorObject[]): never {
  const issues = errors.map(error => {
    const params: Readonly<Record<string, unknown>> = error.params
    const property = params.missingProperty ?? params.additionalProperty
    const suffix = typeof property === 'string' ? `/${property.replaceAll('~', '~0').replaceAll('/', '~1')}` : ''
    return {
      path: `${phase === 'output' ? '/content/structured_content' : ''}${error.instancePath}${suffix}`,
      keyword: error.keyword,
      message: error.message ?? 'Invalid value.',
      schema_path: error.schemaPath,
      params: jsonValue(params)
    }
  })
  const summary = issues.slice(0, 5).map(issue => `${issue.path || '/'}: ${issue.message}`).join('; ').slice(0, 1200)
  fail(phase === 'input' ? 'CAPABILITY_ARGUMENT_INVALID' : 'RESULT_NORMALIZATION_FAILED', phase === 'input' ? 400 : 422,
    `Tool ${phase} does not match its schema.${summary.length > 0 ? ` ${summary}` : ''}`,
    { capability_id: capabilityId, phase, issues })
}

/** Carry repair details through both queued failures and execution failures into model results. */
export function schemaFailureContent(error: unknown): Readonly<Record<string, Json>> | undefined {
  if (!(error instanceof LensError) || (error.code !== 'CAPABILITY_ARGUMENT_INVALID' && error.code !== 'RESULT_NORMALIZATION_FAILED')) return undefined
  return { ...error.details, error_code: error.code, error_message: error.message }
}
