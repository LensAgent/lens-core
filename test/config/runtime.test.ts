import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ConfigRuntime } from '../../apps/server/src/modules/config/runtime.js'

const temporary: string[] = []
afterEach(async () => Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true }))))

describe('Config Runtime', () => {
  it('accepts OpenCode-style inline Provider keys and keeps them out of ConfigDocument', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lens-config-inline-secret-'))
    temporary.push(root)
    const path = join(root, 'lens.jsonc')
    const content = JSON.parse(await readFile(resolve('config/lens.jsonc'), 'utf8')) as Record<string, unknown>
    const providers = content.providers as Record<string, unknown>
    providers['custom-provider-test'] = {
      adapter: '@ai-sdk/openai',
      options: { apiKey: 'test-inline-key', baseURL: 'https://example.test/v1' },
      models: { 'test-model': { contextWindowTokens: 100000 } }
    }
    const roles = content.roles as Record<string, Record<string, unknown>>
    const agent = roles.agent
    if (agent === undefined) throw new Error('Missing Agent Role fixture.')
    agent.model = 'custom-provider-test/test-model'
    agent.modelReasoningEffort = 'high'
    await writeFile(path, JSON.stringify(content), 'utf8')

    const runtime = new ConfigRuntime(path)
    await runtime.loadInitial()
    expect(runtime.current.providers['custom-provider-test']?.options.apiKey).toBe('test-inline-key')
    const documentContent = runtime.document.content
    expect(documentContent).not.toContain('test-inline-key')
    expect(documentContent).toContain('<redacted>')

    const replaced = await runtime.replace(documentContent ?? '', runtime.fileDigest)
    expect(replaced.content).not.toContain('test-inline-key')
    expect(await readFile(path, 'utf8')).toContain('test-inline-key')
    expect(runtime.current.providers['custom-provider-test']?.options.apiKey).toBe('test-inline-key')
  })

  it('applies hot fields, preserves the last valid config, and defers restart-only fields', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lens-config-'))
    temporary.push(root)
    const path = join(root, 'lens.jsonc')
    const base = JSON.parse(await readFile(resolve('config/lens.jsonc'), 'utf8')) as Record<string, unknown>
    await writeFile(path, JSON.stringify(base), 'utf8')
    const runtime = new ConfigRuntime(path)
    await runtime.loadInitial()
    const originalPort = runtime.current.listen.port

    const hot = structuredClone(base)
    const hotConcurrency = hot.concurrency as Record<string, unknown>
    hotConcurrency.instanceMax = 3
    await writeFile(path, JSON.stringify(hot), 'utf8')
    await expect(runtime.reloadFromDisk()).resolves.toBe(true)
    expect(runtime.current.concurrency.instanceMax).toBe(3)
    expect(runtime.pendingRestart).toEqual([])

    const invalid = structuredClone(hot)
    const invalidSnapshot = invalid.snapshot as Record<string, unknown>
    invalidSnapshot.pageSizeDefault = 501
    invalidSnapshot.pageSizeMax = 500
    await writeFile(path, JSON.stringify(invalid), 'utf8')
    await expect(runtime.reloadFromDisk()).resolves.toBe(false)
    expect(runtime.current.concurrency.instanceMax).toBe(3)
    expect(runtime.document).toMatchObject({ file_valid: false })

    const restart = structuredClone(hot)
    const restartListen = restart.listen as Record<string, unknown>
    restartListen.port = originalPort + 1
    await writeFile(path, JSON.stringify(restart), 'utf8')
    await expect(runtime.reloadFromDisk()).resolves.toBe(true)
    expect(runtime.current.listen.port).toBe(originalPort)
    expect(runtime.pendingRestart).toContain('listen')
    expect(runtime.document).toMatchObject({ file_valid: true })
  })

  it('rejects page sizes above the Route contract maximum and oversized Model References', async () => {
    const content = JSON.parse(await readFile(resolve('config/lens.jsonc'), 'utf8')) as Record<string, unknown>
    const runtime = new ConfigRuntime('unused.jsonc')
    const snapshot = content.snapshot as Record<string, unknown>
    snapshot.pageSizeMax = 501
    const pageResult = runtime.validate(JSON.stringify(content))
    expect(pageResult.valid).toBe(false)
    expect(pageResult.errors.map((error) => error.code)).toContain('page_size_max')

    const oversized = JSON.parse(await readFile(resolve('config/lens.jsonc'), 'utf8')) as Record<string, unknown>
    const roles = oversized.roles as Record<string, Record<string, unknown>>
    const agentRole = roles.agent
    if (agentRole === undefined) throw new Error('Missing Agent Role fixture.')
    agentRole.model = `openai/${'m'.repeat(506)}`
    const modelResult = runtime.validate(JSON.stringify(oversized))
    expect(modelResult.valid).toBe(false)

    const oversizedUtf8 = JSON.parse(await readFile(resolve('config/lens.jsonc'), 'utf8')) as Record<string, unknown>
    const utf8Providers = oversizedUtf8.providers as Record<string, Record<string, unknown>>
    const utf8Openai = utf8Providers.openai
    if (utf8Openai === undefined) throw new Error('Missing Provider fixture.')
    const utf8ModelId = '\u6a21'.repeat(200)
    const utf8Reference = `openai/${utf8ModelId}`
    ;(utf8Openai.models as Record<string, unknown>)[utf8ModelId] = {}
    const utf8Roles = oversizedUtf8.roles as Record<string, Record<string, unknown>>
    const utf8Agent = utf8Roles.agent
    if (utf8Agent === undefined) throw new Error('Missing Agent Role fixture.')
    utf8Agent.model = utf8Reference
    const utf8Result = runtime.validate(JSON.stringify(oversizedUtf8))
    expect(utf8Result.errors.map((error) => error.code)).toContain('model_map_ref')

    const invalidModelId = JSON.parse(await readFile(resolve('config/lens.jsonc'), 'utf8')) as Record<string, unknown>
    const invalidProviders = invalidModelId.providers as Record<string, Record<string, unknown>>
    const openai = invalidProviders.openai
    if (openai === undefined) throw new Error('Missing Provider fixture.')
    const models = openai.models as Record<string, unknown>
    models['claude model'] = {}
    const invalidResult = runtime.validate(JSON.stringify(invalidModelId))
    expect(invalidResult.errors.map((error) => error.code)).toContain('model_map_ref')
  })

  it('validates Model Harness Profile assignments', async () => {
    const content = JSON.parse(await readFile(resolve('config/lens.jsonc'), 'utf8')) as Record<string, unknown>
    const providers = content.providers as Record<string, Record<string, unknown>>
    const openai = providers.openai
    if (openai === undefined) throw new Error('Missing Provider fixture.')
    const models = openai.models as Record<string, Record<string, unknown>>
    const model = models['gpt-5']
    if (model === undefined) throw new Error('Missing model fixture.')
    model.harnessProfile = 'coding'
    const runtime = new ConfigRuntime('unused.jsonc')
    const missing = runtime.validate(JSON.stringify(content))
    expect(missing.errors.map((error) => error.code)).toContain('model_harness_profile_not_found')

    content.modelHarnessProfiles = {
      coding: {
        version: 1,
        systemPrompt: {
          sourceVersion: 'coding-v1', content: 'Use coding tools carefully.', container: 'system'
        },
        context: {
          segmentOrder: ['system', 'context', 'input'],
          preserveProviderVisibleOrder: true,
          allowExternalTransforms: false
        },
        semantics: {
          reasoningStateRoundTrip: 'optional',
          thinkingContinuation: 'optional',
          toolResultOrder: 'call_ordinal',
          structuredOutput: 'supported',
          toolDescriptionStyle: 'concise',
          recoveryConstraints: { partialResponseResume: 'forbidden', preserveReasoningState: false }
        },
        effort: { allowed: ['low', 'medium', 'high'], default: 'medium' },
        cache: {
          enabledByDefault: true,
          minimumEligiblePrefixTokens: 1024,
          maximumBreakpoints: 2,
          segmentStability: { system: 'stable', context: 'dynamic', input: 'dynamic' }
        }
      }
    }
    expect(runtime.validate(JSON.stringify(content))).toMatchObject({ valid: true, errors: [] })

    const profiles = content.modelHarnessProfiles as Record<string, Record<string, unknown>>
    const coding = profiles.coding
    if (coding === undefined) throw new Error('Missing Model Harness Profile fixture.')
    coding.effort = { allowed: ['low', 'medium'], default: 'high' }
    const invalidEffort = runtime.validate(JSON.stringify(content))
    expect(invalidEffort.errors.map((error) => error.code)).toContain('model_harness_profile_effort')
  })

  it('validates Provider Prompt Cache settings', async () => {
    const content = JSON.parse(await readFile(resolve('config/lens.jsonc'), 'utf8')) as Record<string, unknown>
    const runtime = new ConfigRuntime('unused.jsonc')
    content.providerPromptCache = {
      enabled: true,
      minimumEligiblePrefixTokens: 1024,
      maximumBreakpoints: 2
    }
    expect(runtime.validate(JSON.stringify(content))).toMatchObject({ valid: true, errors: [] })

    content.providerPromptCache = { maximumBreakpoints: -1, extra: true }
    const invalid = runtime.validate(JSON.stringify(content))
    expect(invalid.valid).toBe(false)
    expect(invalid.errors.some((error) => error.path.includes('/maximumBreakpoints'))).toBe(true)
    expect(invalid.errors.some((error) => error.path.includes('/extra'))).toBe(true)
  })

  it('accepts explicit Verification configuration and rejects duplicate IDs', async () => {
    const content = JSON.parse(await readFile(resolve('config/lens.jsonc'), 'utf8')) as Record<string, unknown>
    content.executive = {
      verification: [{ id: 'tests', description: 'Run the declared test suite.' }]
    }
    const runtime = new ConfigRuntime('unused.jsonc')
    expect(runtime.validate(JSON.stringify(content))).toMatchObject({ valid: true, errors: [] })

    content.executive = {
      verification: [
        { id: 'tests', description: 'Run tests.' },
        { id: 'tests', description: 'Run the full suite.' }
      ]
    }
    const duplicate = runtime.validate(JSON.stringify(content))
    expect(duplicate.errors.map((error) => error.code)).toContain('verification_id_duplicate')
  })

  it('rejects legacy modelRoles, global providerRouting, and defaults fields', async () => {
    const content = JSON.parse(await readFile(resolve('config/lens.jsonc'), 'utf8')) as Record<string, unknown>
    content.modelRoles = { default: 'openai/gpt-5' }
    content.providerRouting = { retry: { maxAttempts: 1 }, fallback: [] }
    content.defaults = { modelReasoningEffort: 'medium', policyPreset: 'Read' }
    const runtime = new ConfigRuntime('unused.jsonc')
    const result = runtime.validate(JSON.stringify(content))
    expect(result.valid).toBe(false)
    expect(result.errors.some((error) => error.path === '/modelRoles')).toBe(true)
    expect(result.errors.some((error) => error.path === '/providerRouting')).toBe(true)
    expect(result.errors.some((error) => error.path === '/defaults')).toBe(true)
  })

  it('requires complete roles and keeps non-agent role permissions empty', async () => {
    const content = JSON.parse(await readFile(resolve('config/lens.jsonc'), 'utf8')) as Record<string, unknown>
    const roles = content.roles as Record<string, Record<string, unknown>>
    delete roles.compactor
    const runtime = new ConfigRuntime('unused.jsonc')
    expect(runtime.validate(JSON.stringify(content)).valid).toBe(false)

    const complete = JSON.parse(await readFile(resolve('config/lens.jsonc'), 'utf8')) as Record<string, unknown>
    const completeRoles = complete.roles as Record<string, Record<string, unknown>>
    const compactorRole = completeRoles.compactor
    if (compactorRole === undefined) throw new Error('Missing Compactor Role fixture.')
    compactorRole.policyPreset = 'Read'
    const invalidCompactor = runtime.validate(JSON.stringify(complete))
    expect(invalidCompactor.errors.map((error) => error.code)).toContain('role_fields_not_empty')
  })

  it('rejects missing Role policies, unsupported Context Strategies, and unsupported reasoning effort', async () => {
    const runtime = new ConfigRuntime('unused.jsonc')
    const missingPolicy = JSON.parse(await readFile(resolve('config/lens.jsonc'), 'utf8')) as Record<string, unknown>
    const missingPolicyRoles = missingPolicy.roles as Record<string, Record<string, unknown>>
    const missingPolicyAgent = missingPolicyRoles.agent
    if (missingPolicyAgent === undefined) throw new Error('Missing Agent Role fixture.')
    missingPolicyAgent.policyPreset = 'Missing'
    expect(runtime.validate(JSON.stringify(missingPolicy)).errors.map((error) => error.code))
      .toContain('role_policy_preset_not_found')

    const contextStrategy = JSON.parse(await readFile(resolve('config/lens.jsonc'), 'utf8')) as Record<string, unknown>
    const contextRoles = contextStrategy.roles as Record<string, Record<string, unknown>>
    const contextSubagent = contextRoles.subagent
    if (contextSubagent === undefined) throw new Error('Missing Subagent Role fixture.')
    contextSubagent.contextStrategy = 'external'
    expect(runtime.validate(JSON.stringify(contextStrategy)).errors.map((error) => error.code))
      .toContain('role_context_strategy')

    const effort = JSON.parse(await readFile(resolve('config/lens.jsonc'), 'utf8')) as Record<string, unknown>
    const effortRoles = effort.roles as Record<string, Record<string, unknown>>
    const effortAgent = effortRoles.agent
    if (effortAgent === undefined) throw new Error('Missing Agent Role fixture.')
    effortAgent.modelReasoningEffort = 'extreme'
    expect(runtime.validate(JSON.stringify(effort)).errors.map((error) => error.code))
      .toContain('role_reasoning_effort')

    const malformedEffort = JSON.parse(await readFile(resolve('config/lens.jsonc'), 'utf8')) as Record<string, unknown>
    const malformedRoles = malformedEffort.roles as Record<string, Record<string, unknown>>
    const malformedAgent = malformedRoles.agent
    if (malformedAgent === undefined) throw new Error('Missing Agent Role fixture.')
    malformedAgent.modelReasoningEffort = 'high effort'
    expect(runtime.validate(JSON.stringify(malformedEffort)).valid).toBe(false)
  })

  it('keeps the last valid config when a registered semantic validator rejects a reload', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lens-config-validator-'))
    temporary.push(root)
    const path = join(root, 'lens.jsonc')
    const base = JSON.parse(await readFile(resolve('config/lens.jsonc'), 'utf8')) as Record<string, unknown>
    await writeFile(path, JSON.stringify(base), 'utf8')
    const runtime = new ConfigRuntime(path)
    await runtime.loadInitial()
    runtime.registerSemanticValidator((candidate) => candidate.roles.agent.capabilities.includes('missing')
      ? [{ path: '/roles/agent/capabilities', code: 'test_missing', message: 'Missing capability.' }]
      : [])

    const invalid = structuredClone(base)
    const roles = invalid.roles as Record<string, Record<string, unknown>>
    const agent = roles.agent
    if (agent === undefined) throw new Error('Missing Agent Role fixture.')
    agent.capabilities = ['missing']
    await writeFile(path, JSON.stringify(invalid), 'utf8')
    await expect(runtime.reloadFromDisk()).resolves.toBe(false)
    expect(runtime.current.roles.agent.capabilities).toEqual([])
    expect(runtime.document.validation_errors).toEqual([
      expect.objectContaining({ code: 'test_missing' })
    ])
  })
})
