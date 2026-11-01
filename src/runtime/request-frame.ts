import type { Json } from '../core/domain.js'

export function buildRequestFrame(input: {
  readonly tools: Json
  readonly reasoningEffort: string | null
  readonly maxOutputTokens: number
  readonly profileId: string
  readonly profileVersion: number
  readonly nativeWebSearch: boolean
}): Json {
  return {
    tools: input.tools,
    reasoning_effort: input.reasoningEffort,
    max_output_tokens: input.maxOutputTokens,
    provider_visible_options: {
      profile_id: input.profileId,
      profile_version: input.profileVersion,
      native_web_search: input.nativeWebSearch
    }
  }
}
