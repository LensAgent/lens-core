import { describe, expect, it } from 'vitest'
import {
  freezeProviderRequest,
  GENERIC_MODEL_HARNESS_PROFILE,
  resolveConfiguredModelHarnessProfile,
  resolveModelHarnessProfile,
  type ModelHarnessProfile
} from '../../apps/server/src/modules/model/model-profile.js'
import type { HarnessConfig } from '../../apps/server/src/modules/config/schema.js'

function profile(id: string, version: number): ModelHarnessProfile {
  return {
    ...GENERIC_MODEL_HARNESS_PROFILE,
    id,
    version,
    systemPrompt: {
      ...GENERIC_MODEL_HARNESS_PROFILE.systemPrompt,
      sourceVersion: `${id}-system-v${version}`,
      content: `Profile ${id} version ${version}.`
    }
  }
}

describe('ModelHarnessProfile', () => {
  it('provides a versioned generic profile for any valid Model Reference', () => {
    expect(resolveModelHarnessProfile('openai/gpt-5')).toEqual(GENERIC_MODEL_HARNESS_PROFILE)
    expect(resolveModelHarnessProfile('gateway/org/model')).toMatchObject({
      id: 'generic',
      version: 1,
      systemPrompt: { sourceVersion: 'generic-system-prompt-v1', container: 'system' },
      context: { preserveProviderVisibleOrder: true, allowExternalTransforms: false }
    })
    expect(() => resolveModelHarnessProfile('Invalid Provider/model')).toThrow(TypeError)
  })

  it('resolves exact, provider, and generic rules deterministically', () => {
    const exact = profile('exact', 2)
    const providerDefault = profile('provider-default', 1)
    const rules = [
      { modelReference: 'openai/*', profile: providerDefault },
      { modelReference: 'openai/gpt-5', profile: exact }
    ]
    expect(resolveModelHarnessProfile('openai/gpt-5', rules)).toEqual(exact)
    expect(resolveModelHarnessProfile('openai/gpt-4.1', [...rules].reverse())).toEqual(providerDefault)
    expect(resolveModelHarnessProfile('anthropic/claude', rules)).toEqual(GENERIC_MODEL_HARNESS_PROFILE)
  })

  it('resolves a versioned profile assigned by model configuration', () => {
    const config = {
      providers: {
        gateway: {
          models: { 'gateway/coder': { harnessProfile: 'coding' } }
        }
      },
      modelHarnessProfiles: {
        coding: {
          version: 2,
          systemPrompt: {
            sourceVersion: 'coding-system-v2', content: 'Use coding tools carefully.', container: 'system'
          },
          context: GENERIC_MODEL_HARNESS_PROFILE.context,
          semantics: GENERIC_MODEL_HARNESS_PROFILE.semantics,
          effort: GENERIC_MODEL_HARNESS_PROFILE.effort,
          cache: {
            enabledByDefault: false, minimumEligiblePrefixTokens: 2048, maximumBreakpoints: 1,
            segmentStability: GENERIC_MODEL_HARNESS_PROFILE.cache.segmentStability
          }
        }
      }
    } as unknown as HarnessConfig
    expect(resolveConfiguredModelHarnessProfile(config, 'gateway/coder')).toMatchObject({
      id: 'coding',
      version: 2,
      systemPrompt: { sourceVersion: 'coding-system-v2', content: 'Use coding tools carefully.' },
      cache: { enabledByDefault: false, minimumEligiblePrefixTokens: 2048, maximumBreakpoints: 1 }
    })
  })

  it('deep clones and freezes logical request inputs with a stable fingerprint', () => {
    const prompt = [{ role: 'user', content: 'hello' }]
    const tools = [{ name: 'read_file', inputSchema: { type: 'object' } }]
    const mutableProfile = structuredClone(profile('custom', 3))
    const first = freezeProviderRequest({
      system: 'system', prompt, tools, profile: mutableProfile, reference: 'openai/gpt-5',
      settings: { reasoning_effort: 'medium', max_retries: 0 }
    })
    const second = freezeProviderRequest({
      system: 'system', prompt, tools, profile: profile('custom', 3), reference: 'openai/gpt-5',
      settings: { reasoning_effort: 'medium', max_retries: 0 }
    })

    expect(first.requestFingerprint).toBe(second.requestFingerprint)
    expect(Object.isFrozen(first)).toBe(true)
    expect(Object.isFrozen(first.prompt)).toBe(true)
    expect(Object.isFrozen(first.tools[0]?.inputSchema)).toBe(true)

    const promptEntry = prompt[0]
    const toolEntry = tools[0]
    if (promptEntry === undefined || toolEntry === undefined) throw new Error('Missing test fixture.')
    promptEntry.content = 'changed later'
    toolEntry.inputSchema.type = 'array'
    Reflect.set(mutableProfile.systemPrompt, 'content', 'changed profile')
    expect(first.prompt).toEqual([{ role: 'user', content: 'hello' }])
    expect(first.tools).toEqual([{ name: 'read_file', inputSchema: { type: 'object' } }])
    expect(first.profile.systemPrompt.content).toBe('Profile custom version 3.')
    expect(first.requestFingerprint).toBe(second.requestFingerprint)
    expect(freezeProviderRequest({
      system: 'system', prompt: first.prompt, tools: first.tools,
      profile: profile('custom', 3), reference: 'openai/gpt-5',
      settings: { reasoning_effort: 'high', max_retries: 0 }
    }).requestFingerprint).not.toBe(first.requestFingerprint)
  })
})
