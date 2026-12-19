import { fixturePair } from './helpers/access.mjs'
import assert from 'node:assert/strict'
import console from 'node:console'
import { test } from 'node:test'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { parse } from 'jsonc-parser'
import { ConfigRuntime } from '../src/config/runtime.ts'
import { AiModelGateway, compileModelRequest } from '../src/runtime/model.ts'
import { modelReasoningEfforts, resolveReasoningEffort, resolveProfile } from '../src/runtime/profile.ts'
import { adapterTarget } from '../src/runtime/manifests.ts'
import { createServer as createHarnessServer } from '../src/http/server.ts'

const { URL, AbortController, structuredClone } = globalThis
const baseline = parse(await readFile(new URL('../config/lens.example.jsonc', import.meta.url), 'utf8'))
const reference = 'openai/gpt-5'
const custom = 'User/自定义 effort + EXACT'
const runtime = new ConfigRuntime('.')
const validate = c => runtime.validate(JSON.stringify(c))
const request = effort => ({ model: reference, messages: [{ role: 'user', content: 'hello' }], tools: [], reasoningEffort: effort, signal: new AbortController().signal })

test('Model overrides Provider efforts, with no built-in ladder or normalization', () => {
  const c = structuredClone(baseline)
  c.providers.openai.reasoningEfforts = ['provider-only', custom]
  c.providers.openai.models['gpt-5'].reasoningEfforts = [custom]
  for (const role of Object.values(c.roles)) role.modelReasoningEffort = custom
  assert.equal(validate(c).valid, true)
  assert.deepEqual(modelReasoningEfforts(c, reference), [custom])
  assert.equal(resolveReasoningEffort(c, reference, custom), custom)
  assert.throws(() => resolveReasoningEffort(c, reference, 'provider-only'), { code: 'MODEL_EFFORT_UNSUPPORTED' })
  assert.throws(() => resolveReasoningEffort(c, reference, 'high'), { code: 'MODEL_EFFORT_UNSUPPORTED' })
  assert.throws(() => resolveReasoningEffort(c, reference, null), { code: 'MODEL_EFFORT_UNSUPPORTED' })
  delete c.providers.openai.reasoningEfforts
  assert.equal(validate(c).valid, true, 'a Model declaration does not require a Provider default')
  delete c.providers.openai.models['gpt-5'].reasoningEfforts
  assert.equal(validate(c).valid, false, 'missing declarations must not restore the old ladder')
  for (const efforts of [[], [''], ['duplicate', 'duplicate']]) {
    c.providers.openai.reasoningEfforts = efforts
    assert.equal(validate(c).valid, false)
  }
})

test('all role selections and fallback models are validated against their configured lists', () => {
  for (const roleName of Object.keys(baseline.roles)) {
    const c = structuredClone(baseline)
    c.roles[roleName].modelReasoningEffort = custom
    assert.equal(validate(c).valid, false, roleName)
    c.providers.openai.reasoningEfforts.push(custom)
    assert.equal(validate(c).valid, true, roleName)
    c.providers.openai.models.fallback = { maxOutputTokens: 8192, contextWindowTokens: 100000, reasoningEfforts: ['different'] }
    c.roles[roleName].providerRouting.fallback = ['openai/fallback']
    assert.equal(validate(c).valid, false, roleName)
    c.providers.openai.models.fallback.reasoningEfforts = [custom]
    assert.equal(validate(c).valid, true, roleName)
  }
  const c = structuredClone(baseline)
  c.modelHarnessProfiles.custom = structuredClone(resolveProfile(c).value)
  c.providers.openai.models['gpt-5'].harnessProfile = 'custom'
  assert.equal(validate(c).valid, true, 'Profiles no longer require or define an effort ladder')
})

test('all adapters send custom effort and none verbatim; Provider errors remain Provider errors', async t => {
  t.mock.method(console, 'error', () => {})
  const captured = []
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    captured.push({ body: JSON.parse(chunks.join('')), headers: req.headers })
    res.writeHead(400, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'endpoint rejected the user effort' } }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  for (const adapter of ['@ai-sdk/openai', '@ai-sdk/anthropic', '@ai-sdk/openai-compatible']) {
    const c = structuredClone(baseline)
    c.providers.openai.adapter = adapter
    c.providers.openai.models['gpt-5'].maxOutputTokens = 12345
    c.providers.openai.options = { apiKey: 'fixture', baseURL: `http://127.0.0.1:${server.address().port}/v1`, headers: { 'x-fixture': 'preserved' } }
    c.providers.openai.reasoningEfforts = [custom, 'none']
    const gateway = new AiModelGateway({ current: { config: c } }, adapterTarget('node'))
    for (const effort of [custom, 'none', null]) {
      const before = captured.length
      await assert.rejects(async () => { for await (const event of gateway.stream(request(effort))) void event }, /endpoint rejected the user effort/u)
      assert.equal(captured.length, before + 1, 'the SDK must not reject, omit, or retry a user effort')
      const { body, headers } = captured.at(-1)
      assert.equal(body.max_output_tokens ?? body.max_tokens ?? body.max_completion_tokens, 12345, adapter)
      const actual = adapter === '@ai-sdk/openai' ? body.reasoning?.effort : adapter === '@ai-sdk/anthropic' ? body.output_config?.effort : body.reasoning_effort
      assert.equal(actual, effort ?? undefined, adapter)
      assert.equal(body.thinking, undefined, 'Lens must not infer thinking settings from effort')
      assert.equal(headers['x-fixture'], 'preserved')
      if (adapter === '@ai-sdk/openai') {
        assert.equal(body.store, false)
        assert.ok(body.include.includes('reasoning.encrypted_content'))
      }
    }
    const before = captured.length
    await assert.rejects(async () => { for await (const event of gateway.stream(request('not-listed'))) void event }, { code: 'MODEL_EFFORT_UNSUPPORTED' })
    assert.equal(captured.length, before, 'unlisted values fail before transport')
  }
})

test('effort participates in persisted request options and cache fingerprints', () => {
  const c = structuredClone(baseline)
  c.providers.openai.reasoningEfforts = [custom, 'other']
  const first = compileModelRequest(request(custom), c)
  const second = compileModelRequest(request('other'), c)
  assert.equal(first.reasoningEffort, custom)
  assert.deepEqual(first.bodyOptions, { reasoning: { effort: custom } })
  assert.equal(first.providerOptions.openai.reasoningEffort, undefined, 'SDK enums do not own the user value')
  assert.notEqual(first.cachePlan.requestOptionsDigest, second.cachePlan.requestOptionsDigest)
  assert.notEqual(first.cachePlan.providerVisibleFingerprint, second.cachePlan.providerVisibleFingerprint)
})

test('Catalog distinguishes terminal policy from client permissions before a task starts', async t => {
  const config = structuredClone(baseline)
  const permissions = ['project.read', 'config.read']
  const app = createHarnessServer({
    store: { getProject: () => ({ id: 'project' }) }, config: { current: { config, digest: 'test', metadataRevision: 1 } },
    pair: fixturePair({ permissions, metadataRevision: 1 }), observability: { record() {} }, defaultProjectId: 'project',
    runtime: () => ({ registry: { list: () => [] } }), ready: () => ({ mode: 'full', blockers: [] })
  })
  t.after(() => app.close())
  const access = async () => {
    const response = await app.inject({ url: '/api/v1/config/options' })
    assert.equal(response.statusCode, 200, response.body)
    return response.json().data.policy_presets.find(preset => preset.name === 'Write').terminal_access
  }
  assert.equal(await access(), 'policy_denied')
  config.policyPresets.Write.capabilities.terminal_command_run = 'ask'
  assert.equal(await access(), 'permission_denied')
  permissions.push('process.execute')
  assert.equal(await access(), 'ask')
  config.policyPresets.Write.capabilities.terminal_command_run = 'full_access'
  assert.equal(await access(), 'permission_denied')
  config.roles.agent.capabilities = []
  assert.equal(await access(), 'unassigned')
})

test('HTTP catalog and Agent edits use the effective Model list', async t => {
  const c = structuredClone(baseline)
  c.providers.openai.reasoningEfforts = ['provider-default']
  c.providers.openai.models['gpt-5'].reasoningEfforts = [custom, 'second']
  c.providers.openai.options.apiKey = { env: 'LENS_FIXTURE_MISSING_CREDENTIAL' }
  const agent = { id: 'agent', model: reference, model_reasoning_effort: custom, name: 'test', policy_preset: 'Read' }
  let updated
  const app = createHarnessServer({
    store: { getProject: () => ({ id: 'project' }), getAgent: () => agent, activeRunAuthority: () => undefined, updateAgent: (_project, _agent, _revision, input) => { updated = input; return input } },
    config: { current: { config: c, digest: 'test', metadataRevision: 1 } },
    pair: fixturePair({ metadataRevision: 1 }),
    models: new AiModelGateway({ current: { config: c } }, adapterTarget('node')),
    observability: { record() {} }, defaultProjectId: 'project', runtime: () => ({ registry: { list: () => [] } }),
    ready: () => ({ mode: 'full', blockers: [] })
  })
  t.after(() => app.close())
  const catalog = await app.inject({ method: 'GET', url: '/api/v1/config/options' })
  assert.equal(catalog.statusCode, 200, catalog.body)
  assert.deepEqual(catalog.json().data.models[0].allowed_reasoning_efforts, [custom, 'second'])
  assert.equal(catalog.json().data.models[0].default_reasoning_effort, custom)
  assert.equal(catalog.json().data.models[0].credential_status, 'missing')
  assert.ok(!catalog.body.includes('LENS_FIXTURE_MISSING_CREDENTIAL'))
  c.providers.openai.options.apiKey = 'fixture-value-not-for-catalog'
  const configured = await app.inject({ url: '/api/v1/config/options' })
  assert.equal(configured.json().data.models[0].credential_status, 'present')
  assert.ok(!configured.body.includes('fixture-value-not-for-catalog'))
  c.providers.local = { ...c.providers.openai, adapter: '@ai-sdk/openai-compatible', options: { baseURL: 'http://localhost' } }
  const local = await app.inject({ url: '/api/v1/config/options' })
  assert.equal(local.json().data.models.find(entry => entry.model_reference === 'local/gpt-5').credential_status, 'optional')
  const valid = await app.inject({ method: 'PATCH', url: '/api/v1/agents/agent', payload: { expected_revision: 0, model_reasoning_effort: 'second' } })
  assert.equal(valid.statusCode, 200, valid.body)
  assert.equal(updated.modelReasoningEffort, 'second')
  updated = undefined
  const invalid = await app.inject({ method: 'PATCH', url: '/api/v1/agents/agent', payload: { expected_revision: 0, model_reasoning_effort: 'provider-default' } })
  assert.equal(invalid.statusCode, 400, invalid.body)
  assert.equal(invalid.json().error.code, 'MODEL_EFFORT_UNSUPPORTED')
  assert.equal(updated, undefined)
})
