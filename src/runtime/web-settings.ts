import { ownEntry } from '../config/lookup.js'
import type { HarnessConfig } from '../config/schema.js'
import { fail } from '../core/domain.js'

export const nativeSearchTool = 'native_web_search'

export function standaloneWebEnabled(config: Pick<HarnessConfig, 'web'>, capabilityId: string): boolean {
  if (capabilityId === 'web_fetch') return config.web?.fetch?.enabled ?? true
  if (capabilityId !== 'web_search') return true
  const mode = config.web?.search?.mode ?? 'standalone'
  return mode === 'standalone' || mode === 'both'
}

/** Capability declarations are explicit: an adapter alone cannot prove endpoint support. */
export function resolveWebSearch(config: HarnessConfig, reference: string) {
  const separator = reference.indexOf('/')
  const provider = separator > 0 ? ownEntry(config.providers, reference.slice(0, separator)) : undefined
  const model = separator > 0 ? ownEntry(provider?.models, reference.slice(separator + 1)) : undefined
  if (provider === undefined || model === undefined) fail('MODEL_NOT_FOUND', 404, `Model ${reference} is not configured.`)
  const mode = config.web?.search?.mode ?? 'standalone'
  const supported = model.nativeWebSearch === true && (provider.adapter === '@ai-sdk/openai' || provider.adapter === '@ai-sdk/anthropic')
  const requested = mode === 'native' || mode === 'both'
  return {
    mode,
    native_supported: supported,
    native_enabled: requested && supported,
    standalone_enabled: standaloneWebEnabled(config, 'web_search'),
    standalone_backend: config.web?.search?.standalone?.backend ?? 'exa',
    fetch_enabled: standaloneWebEnabled(config, 'web_fetch'),
    unavailable_reason: requested && !supported ? 'native_search_not_supported' : null
  }
}

export function authorizeNativeSearch(config: HarnessConfig, reference: string, policy: unknown): boolean {
  const resolved = resolveWebSearch(config, reference)
  if (resolved.mode === 'native' && !resolved.native_enabled) fail('WEB_NATIVE_UNAVAILABLE', 409, 'Native search is not supported by the selected model. Declare support only for a verified endpoint, or select another search mode.')
  if (!resolved.native_enabled) return false
  if (policy !== 'external' && policy !== 'full_access') {
    fail('WEB_NATIVE_PERMISSION_REQUIRED', 403, 'Native search requires an assigned web_search capability with external or full_access policy before the model request. Per-call approval cannot intercept provider-side searches.')
  }
  return true
}
