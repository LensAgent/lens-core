import type { Json } from '../../core/domain.js'

export function projectResult(result: Readonly<Record<string, Json>>): Readonly<Record<string, Json>> {
  const content = result.content ?? null
  const artifacts: readonly Json[] = Array.isArray(result.artifacts) ? (result.artifacts as readonly Json[]) : []
  return {
    id: result.id ?? null,
    result_id: result.id ?? null,
    call_id: result.call_id ?? null,
    outcome: result.outcome ?? null,
    text: typeof content === 'string' ? content : null,
    structured: typeof content === 'object' ? content : null,
    artifact_ids: artifacts
      .map((artifact) => jsonRecord(artifact)?.id)
      .filter((value): value is string => typeof value === 'string'),
    truncated: result.truncated === true,
    payload: { capture: result.capture ?? 'unknown', stored: result.stored ?? 'unknown', view: result.truncated === true ? 'preview' : 'full' },
    created_at: result.created_at ?? null
  }
}

function jsonRecord(value: Json | undefined): Readonly<Record<string, Json>> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  return value as Readonly<Record<string, Json>>
}
