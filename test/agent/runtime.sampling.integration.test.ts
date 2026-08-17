import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { streamText } from 'ai'
import { afterEach, describe, expect, it } from 'vitest'
import { AgentRuntime } from '../../apps/server/src/modules/agent/runtime.js'
import { registerCoreCapabilities } from '../../apps/server/src/modules/capability/core.js'
import { CapabilityRegistry } from '../../apps/server/src/modules/capability/registry.js'
import { ConfigRuntime } from '../../apps/server/src/modules/config/runtime.js'
import { compactionProjectionDigest } from '../../apps/server/src/modules/context/builder.js'
import { EventBus } from '../../apps/server/src/modules/events/event-bus.js'
import { DirectCallRuntime } from '../../apps/server/src/modules/execution/direct-call-runtime.js'
import { StructuredLogRecorder } from '../../apps/server/src/modules/observability/structured-log.js'
import { openDatabase } from '../../apps/server/src/modules/store/database.js'
import { LensStore } from '../../apps/server/src/modules/store/store.js'
import { digestJson } from '../../apps/server/src/shared/codec.js'

const temporary: string[] = []

function configuredRoleModel(content: Record<string, unknown>, roleName = 'agent'): Record<string, unknown> {
  const roles = content.roles as Record<string, Record<string, unknown>>
  const reference = roles[roleName]?.model
  if (typeof reference !== 'string') throw new Error(`Missing ${roleName} model fixture.`)
  const slash = reference.indexOf('/')
  const providers = content.providers as Record<string, Record<string, unknown>>
  const provider = providers[reference.slice(0, slash)]
  if (provider === undefined) throw new Error(`Missing ${roleName} Provider fixture.`)
  const models = provider.models as Record<string, unknown>
  const model = models[reference.slice(slash + 1)]
  if (typeof model !== 'object' || model === null || Array.isArray(model)) {
    throw new Error(`Missing ${roleName} model configuration fixture.`)
  }
  return model as Record<string, unknown>
}

afterEach(async () => {
  await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

describe('Agent Runtime sampling', () => {
  it('digests Compaction Projection from ordered segments and source mappings', () => {
    const segment = {
      unit_id: 'unit:1',
      text: 'same projection',
      source_item_ids: ['context:1']
    }
    const segments = [segment]
    const digest = compactionProjectionDigest(segments)

    expect(compactionProjectionDigest(structuredClone(segments))).toBe(digest)
    expect(compactionProjectionDigest([{ ...segment, source_item_ids: ['context:2'] }]))
      .not.toBe(digest)
    expect(compactionProjectionDigest([{ ...segment, text: 'changed projection' }]))
      .not.toBe(digest)
  })

  it('reuses the frozen request and degrades a cache planner failure before content starts', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lens-agent-sampling-'))
    temporary.push(root)
    await mkdir(join(root, 'config'), { recursive: true })
    const configPath = join(root, 'config', 'lens.jsonc')
    await writeFile(configPath, await readFile(resolve('config/lens.jsonc'), 'utf8'), 'utf8')
    const config = new ConfigRuntime(configPath)
    await config.loadInitial()
    const events = new EventBus({
      configDigest: config.activeDigest,
      pairDigest: 'sha256:test',
      runtimeContractDigest: 'sha256:test'
    }, config.current.sse)
    const logs = new StructuredLogRecorder()
    const store = new LensStore(
      openDatabase(resolve('.'), resolve(root, config.current.database.path)),
      events,
      undefined,
      logs
    )
    const registry = new CapabilityRegistry()
    registerCoreCapabilities(registry, { store, workspaceRoot: root })
    const directCalls = new DirectCallRuntime(store, registry, root, config.current.concurrency)
    const requests: Readonly<Record<string, unknown>>[] = []
    const modelStream = ((options: Readonly<Record<string, unknown>>) => {
      requests.push(options)
      if (requests.length === 1) throw Object.assign(new Error('Temporary Provider failure.'), { statusCode: 503 })
      let emitted = false
      const stream: AsyncIterable<Readonly<Record<string, unknown>>> = {
        [Symbol.asyncIterator](): AsyncIterator<Readonly<Record<string, unknown>>> {
          return {
            next: () => {
              if (emitted) return Promise.resolve({ done: true, value: undefined })
              emitted = true
              return Promise.resolve({ done: false, value: { type: 'text-delta', text: 'done' } })
            }
          }
        }
      }
      return {
        stream,
        usage: Promise.resolve({ inputTokens: 1, outputTokens: 1 })
      } as unknown as ReturnType<typeof streamText>
    }) as unknown as typeof streamText
    const runtime = new AgentRuntime(
      store,
      config,
      registry,
      directCalls,
      events,
      root,
      modelStream,
      () => { throw new Error('Injected Cache Planner failure.') },
      undefined,
      logs
    )
    const previousApiKey = process.env.OPENAI_API_KEY
    process.env.OPENAI_API_KEY = 'test-key'
    try {
      const task = await store.createTask('Frozen sampling retry')
      const agent = await store.createAgent({
        taskId: String(task.task_id), name: 'Agent',
        defaults: {
          model: config.current.roles.agent.model,
          modelReasoningEffort: config.current.roles.agent.modelReasoningEffort,
          policyPreset: config.current.roles.agent.policyPreset ?? 'Read'
        },
        definitions: registry.snapshotsForNewAgent()
      })
      await store.enqueueMessage({
        agentId: String(agent.agent_id), clientId: 'sha256:client',
        idempotencyKey: 'frozen-retry-1', requestDigest: 'sha256:frozen-retry-1',
        text: 'finish without tools'
      })
      runtime.kick(String(agent.agent_id))
      await waitFor(() => store.runsPage(String(agent.agent_id)).items
        .some((run) => run.status === 'COMPLETED'))

      expect(requests).toHaveLength(2)
      expect(requests[1]?.model).toBe(requests[0]?.model)
      expect(requests[1]?.system).toBe(requests[0]?.system)
      expect(requests[1]?.prompt).toBe(requests[0]?.prompt)
      expect(requests[1]?.providerOptions).toEqual(requests[0]?.providerOptions)
      expect(requests[0]?.providerOptions).toEqual({
        openai: { reasoningEffort: config.current.roles.agent.modelReasoningEffort }
      })
      expect(requests[0]?.prompt).toContain('SYSTEM: [Capability Catalog]')
      expect(requests[0]?.prompt).toContain('"capability_id":"capability_search"')
      const attempts = store.modelAttemptsForAgent(String(agent.agent_id)).items
      expect(attempts.map((attempt) => attempt.status)).toEqual(['FAILED', 'COMPLETED'])
      const modelEvents = logs.records().filter((record) => record.component === 'model-runtime')
      expect(modelEvents.filter((record) => record.event === 'model_attempt.prepared')).toHaveLength(2)
      expect(modelEvents.filter((record) => record.event === 'model_attempt.dispatch_committed')).toHaveLength(2)
      expect(modelEvents.filter((record) => record.event === 'model_attempt.provider_dispatch_started')).toHaveLength(2)
      expect(modelEvents.filter((record) => record.event === 'model_attempt.first_content')).toHaveLength(1)
      expect(modelEvents.filter((record) => record.event === 'model_attempt.terminal')).toHaveLength(2)
      expect(JSON.stringify(modelEvents)).not.toContain('finish without tools')
      const details = attempts.map((attempt) => store.modelAttemptDetail(String(attempt.attempt_id), true))
      const initialDetail = details[0]
      const retryDetail = details[1]
      if (initialDetail === undefined || retryDetail === undefined) throw new Error('Missing ModelAttempt details.')
      expect(initialDetail.prompt_prefix_manifest).toEqual([])
      expect(details[1]).toMatchObject({
        input_digest: initialDetail.input_digest,
        preparation_digest: initialDetail.preparation_digest,
        context_projection_digest: initialDetail.context_projection_digest,
        prompt_prefix_manifest: initialDetail.prompt_prefix_manifest
      })
      const providerCache = retryDetail.provider_cache as Readonly<Record<string, unknown>>
      const profile = providerCache.profile as Readonly<Record<string, unknown>>
      expect(providerCache.request_fingerprint).toBe(initialDetail.input_digest)
      expectPreparationDigest(initialDetail)
      expect(initialDetail.context_projection_digest)
        .not.toBe(providerCache.provider_visible_fingerprint)
      expect(providerCache).toMatchObject({
        status: 'indeterminate',
        provider_visible_fingerprint_version: 'provider-visible-fingerprint-v1',
        hints_applied: false,
        diagnostics: [{ code: 'cache_planner_failed' }],
        context_source: {
          id: 'core.context-source',
          version: '1'
        }
      })
      const sourceMetadata = providerCache.context_source as Readonly<Record<string, unknown>>
      for (const key of ['input_digest', 'output_digest', 'source_map_digest']) {
        expect(sourceMetadata[key]).toMatch(/^sha256:/)
      }
      expect(profile).toMatchObject({ id: 'generic', version: 1 })
    } finally {
      if (previousApiKey === undefined) delete process.env.OPENAI_API_KEY
      else process.env.OPENAI_API_KEY = previousApiKey
      await Promise.all([runtime.shutdown(), directCalls.shutdown()])
      store.close()
    }
  })

  it('uses the same core Context Source contract for Agent and Compaction preparation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lens-compaction-source-'))
    temporary.push(root)
    await mkdir(join(root, 'config'), { recursive: true })
    const configPath = join(root, 'config', 'lens.jsonc')
    await writeFile(configPath, await readFile(resolve('config/lens.jsonc'), 'utf8'), 'utf8')
    const config = new ConfigRuntime(configPath)
    await config.loadInitial()
    const events = new EventBus({
      configDigest: config.activeDigest, pairDigest: 'sha256:test', runtimeContractDigest: 'sha256:test'
    }, config.current.sse)
    const logs = new StructuredLogRecorder()
    const store = new LensStore(
      openDatabase(resolve('.'), resolve(root, config.current.database.path)), events, undefined, logs
    )
    const registry = new CapabilityRegistry()
    registerCoreCapabilities(registry, { store, workspaceRoot: root })
    const directCalls = new DirectCallRuntime(store, registry, root, config.current.concurrency)
    const requests: Readonly<Record<string, unknown>>[] = []
    const modelStream = ((options: Readonly<Record<string, unknown>>) => {
      requests.push(options)
      if (options.maxOutputTokens !== undefined) {
        return {
          textStream: oneItemStream('Compacted redacted context.'),
          usage: Promise.resolve({ inputTokens: 1, outputTokens: 1 })
        } as unknown as ReturnType<typeof streamText>
      }
      return {
        stream: oneItemStream({ type: 'text-delta', text: 'Agent response.' }),
        usage: Promise.resolve({ inputTokens: 1, outputTokens: 1 })
      } as unknown as ReturnType<typeof streamText>
    }) as unknown as typeof streamText
    const runtime = new AgentRuntime(
      store, config, registry, directCalls, events, root, modelStream, undefined, undefined, logs
    )
    const previousApiKey = process.env.OPENAI_API_KEY
    process.env.OPENAI_API_KEY = 'test-key'
    try {
      const task = await store.createTask('Compaction Context Source')
      const agent = await store.createAgent({
        taskId: String(task.task_id), name: 'Agent', initialPrompt: 'secret older context',
        defaults: {
          model: config.current.roles.agent.model,
          modelReasoningEffort: config.current.roles.agent.modelReasoningEffort,
          policyPreset: config.current.roles.agent.policyPreset ?? 'Read'
        },
        definitions: registry.snapshotsForNewAgent()
      })
      const agentId = String(agent.agent_id)
      await store.enqueueMessage({
        agentId, clientId: 'sha256:client', idempotencyKey: 'compaction-hook-1',
        requestDigest: 'sha256:compaction-hook-1', text: 'continue'
      })
      runtime.kick(agentId)
      await waitFor(() => store.runsPage(agentId).items.some((run) => run.status === 'COMPLETED'))

      const before = store.contextPage(agentId, 'forward')
      const groupIds = [...new Set(before.items.map((item) => String(item.turn_group_id)))]
      const pivotTurnGroupId = groupIds[1]
      if (pivotTurnGroupId === undefined) throw new Error('Missing Compaction pivot TurnGroup.')
      await runtime.compact(agentId, Number(before.collection_revision), pivotTurnGroupId)

      const compactorRequest = requests.find((request) => request.maxOutputTokens !== undefined)
       expect(compactorRequest?.prompt).toContain('secret older context')
      const compaction = store.modelAttemptsForAgent(agentId).items
        .map((attempt) => store.modelAttemptDetail(String(attempt.attempt_id), true))
        .find((attempt) => (attempt.summary as Readonly<Record<string, unknown>>).attempt_kind === 'compaction')
      if (compaction === undefined) throw new Error('Missing Compaction ModelAttempt.')
      expect(compaction.source_digest).toMatch(/^sha256:/)
      expect(compaction.provider_cache).toMatchObject({
        context_source: { id: 'core.context-source', version: '1' }
      })
      expect(compaction.preparation_metadata).toMatchObject({
        context_source: { id: 'core.context-source', version: '1' }
      })
      const compactionLogEvents = logs.records()
        .filter((record) => record.attemptKind === 'compaction')
        .map((record) => record.event)
      expect(compactionLogEvents).toEqual(expect.arrayContaining([
        'model_attempt.prepared',
        'model_attempt.dispatch_committed',
        'model_attempt.provider_dispatch_started',
        'model_attempt.first_content',
        'model_attempt.terminal'
      ]))
      expect(JSON.stringify(logs.records())).not.toContain('secret older context')
    } finally {
      if (previousApiKey === undefined) delete process.env.OPENAI_API_KEY
      else process.env.OPENAI_API_KEY = previousApiKey
      await Promise.all([runtime.shutdown(), directCalls.shutdown()])
      store.close()
    }
  })

  it('runs Automatic Compaction through the core Context Source before the next Step', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lens-automatic-compaction-source-'))
    temporary.push(root)
    await mkdir(join(root, 'config'), { recursive: true })
    const configPath = join(root, 'config', 'lens.jsonc')
    const content = JSON.parse(await readFile(resolve('config/lens.jsonc'), 'utf8')) as Record<string, unknown>
    const model = configuredRoleModel(content)
    model.contextWindowTokens = 100
    model.usageReliable = true
    content.contextBudget = { outputReserveTokens: 1, safetyMarginTokens: 1 }
    content.compaction = { preservedSegmentBytes: 1, summaryMaxTokens: 8000 }
    await writeFile(configPath, JSON.stringify(content), 'utf8')
    const config = new ConfigRuntime(configPath)
    await config.loadInitial()
    const events = new EventBus({
      configDigest: config.activeDigest, pairDigest: 'sha256:test', runtimeContractDigest: 'sha256:test'
    }, config.current.sse)
    const store = new LensStore(openDatabase(resolve('.'), resolve(root, config.current.database.path)), events)
    const registry = new CapabilityRegistry()
    registerCoreCapabilities(registry, { store, workspaceRoot: root })
    const directCalls = new DirectCallRuntime(store, registry, root, config.current.concurrency)
    let providerRequests = 0
    const modelStream = ((options: Readonly<Record<string, unknown>>) => {
      providerRequests += 1
      if (options.maxOutputTokens !== undefined) {
        return {
          textStream: oneItemStream('Automatically compacted context.'),
          usage: Promise.resolve({ inputTokens: 1, outputTokens: 1 })
        } as unknown as ReturnType<typeof streamText>
      }
      return {
        stream: oneItemStream({ type: 'text-delta', text: 'High usage response.' }),
        usage: Promise.resolve(providerRequests === 1
          ? { inputTokens: 380000, outputTokens: 1, inputTokenDetails: {} }
          : { inputTokens: 1, outputTokens: 1, inputTokenDetails: {} })
      } as unknown as ReturnType<typeof streamText>
    }) as unknown as typeof streamText
    const runtime = new AgentRuntime(store, config, registry, directCalls, events, root, modelStream)
    const previousApiKey = process.env.OPENAI_API_KEY
    process.env.OPENAI_API_KEY = 'test-key'
    try {
      const task = await store.createTask('Automatic Compaction Context Source')
      const agent = await store.createAgent({
        taskId: String(task.task_id), name: 'Agent', initialPrompt: 'older context '.repeat(17),
        defaults: {
          model: config.current.roles.agent.model,
          modelReasoningEffort: config.current.roles.agent.modelReasoningEffort,
          policyPreset: config.current.roles.agent.policyPreset ?? 'Read'
        },
        definitions: registry.snapshotsForNewAgent()
      })
      const agentId = String(agent.agent_id)
      await store.enqueueMessage({
        agentId, clientId: 'sha256:client', idempotencyKey: 'automatic-hook-1',
        requestDigest: 'sha256:automatic-hook-1', text: 'complete the high usage Step'
      })
      runtime.kick(agentId)
      await waitFor(() => store.runsPage(agentId).items.some((run) => run.status === 'COMPLETED'))
      const attemptCount = store.modelAttemptsForAgent(agentId).items.length

      const enqueued = await store.enqueueMessage({
        agentId, clientId: 'sha256:client', idempotencyKey: 'automatic-hook-2',
        requestDigest: 'sha256:automatic-hook-2', text: 'trigger automatic compaction '.repeat(4)
      })
      runtime.kick(agentId)
      await waitFor(() => store.runsPage(agentId).items.some((run) =>
        run.run_id === enqueued.run_id && run.status === 'COMPLETED'))

      expect(store.runsPage(agentId).items.find((run) => run.run_id === enqueued.run_id))
        .toMatchObject({ status: 'COMPLETED', error_code: null })
      const attempts = store.modelAttemptsForAgent(agentId).items
      expect(attempts).toHaveLength(attemptCount + 2)
      expect(attempts.some((attempt) => attempt.attempt_kind === 'compaction' && attempt.status === 'COMPLETED')).toBe(true)
      expect(providerRequests).toBe(3)
    } finally {
      if (previousApiKey === undefined) delete process.env.OPENAI_API_KEY
      else process.env.OPENAI_API_KEY = previousApiKey
      await Promise.all([runtime.shutdown(), directCalls.shutdown()])
      store.close()
    }
  })

  it('runs Reactive Compaction once and retries only the model request', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lens-reactive-compaction-source-'))
    temporary.push(root)
    await mkdir(join(root, 'config'), { recursive: true })
    const configPath = join(root, 'config', 'lens.jsonc')
    const content = JSON.parse(await readFile(resolve('config/lens.jsonc'), 'utf8')) as Record<string, unknown>
    const roles = content.roles as { agent: Record<string, unknown> }
    roles.agent.providerRouting = { retryMaxAttempts: 1, fallback: [] }
    content.compaction = { preservedSegmentBytes: 1, summaryMaxTokens: 8000 }
    await writeFile(configPath, JSON.stringify(content), 'utf8')
    const config = new ConfigRuntime(configPath)
    await config.loadInitial()
    const events = new EventBus({
      configDigest: config.activeDigest, pairDigest: 'sha256:test', runtimeContractDigest: 'sha256:test'
    }, config.current.sse)
    const store = new LensStore(openDatabase(resolve('.'), resolve(root, config.current.database.path)), events)
    const registry = new CapabilityRegistry()
    registerCoreCapabilities(registry, { store, workspaceRoot: root })
    const directCalls = new DirectCallRuntime(store, registry, root, config.current.concurrency)
    let providerRequests = 0
    const modelStream = ((options: Readonly<Record<string, unknown>>) => {
      providerRequests += 1
      if (options.maxOutputTokens !== undefined) {
        return {
          textStream: oneItemStream('Reactively compacted context.'),
          usage: Promise.resolve({ inputTokens: 1, outputTokens: 1 })
        } as unknown as ReturnType<typeof streamText>
      }
      if (providerRequests > 1) {
        return {
          stream: oneItemStream({ type: 'text-delta', text: 'Recovered response.' }),
          usage: Promise.resolve({ inputTokens: 1, outputTokens: 1 })
        } as unknown as ReturnType<typeof streamText>
      }
      const stream: AsyncIterable<Readonly<Record<string, unknown>>> = {
        [Symbol.asyncIterator](): AsyncIterator<Readonly<Record<string, unknown>>> {
          return {
            next: () => {
              return Promise.reject(Object.assign(new Error('Prompt exceeds the context window.'), {
                statusCode: 400,
                responseBody: '{"error":{"code":"context_length_exceeded"}}'
              }))
            }
          }
        }
      }
      return {
        stream,
        usage: Promise.resolve({ inputTokens: 1, outputTokens: 1 })
      } as unknown as ReturnType<typeof streamText>
    }) as unknown as typeof streamText
    const runtime = new AgentRuntime(store, config, registry, directCalls, events, root, modelStream)
    const previousApiKey = process.env.OPENAI_API_KEY
    process.env.OPENAI_API_KEY = 'test-key'
    try {
      const task = await store.createTask('Reactive Compaction Context Source')
      const agent = await store.createAgent({
        taskId: String(task.task_id), name: 'Agent', initialPrompt: 'older context',
        defaults: {
          model: config.current.roles.agent.model,
          modelReasoningEffort: config.current.roles.agent.modelReasoningEffort,
          policyPreset: config.current.roles.agent.policyPreset ?? 'Read'
        },
        definitions: registry.snapshotsForNewAgent()
      })
      const agentId = String(agent.agent_id)
      const enqueued = await store.enqueueMessage({
        agentId, clientId: 'sha256:client', idempotencyKey: 'reactive-hook-1',
        requestDigest: 'sha256:reactive-hook-1', text: 'trigger reactive compaction'
      })
      runtime.kick(agentId)
      await waitFor(() => store.runsPage(agentId).items.some((run) =>
        run.run_id === enqueued.run_id && run.status === 'COMPLETED'))

      expect(store.runsPage(agentId).items.find((run) => run.run_id === enqueued.run_id))
        .toMatchObject({ status: 'COMPLETED', error_code: null })
      expect(store.stepsPage(String(enqueued.run_id)).items[0])
        .toMatchObject({ status: 'COMPLETED', error_code: null })
      const attempts = store.modelAttemptsForAgent(agentId).items
      expect(attempts).toHaveLength(3)
      expect(attempts).toEqual(expect.arrayContaining([
        expect.objectContaining({ attempt_kind: 'agent', status: 'FAILED' }),
        expect.objectContaining({ attempt_kind: 'compaction', status: 'COMPLETED' }),
        expect.objectContaining({ attempt_kind: 'agent', status: 'COMPLETED' })
      ]))
      expect(providerRequests).toBe(3)
    } finally {
      if (previousApiKey === undefined) delete process.env.OPENAI_API_KEY
      else process.env.OPENAI_API_KEY = previousApiKey
      await Promise.all([runtime.shutdown(), directCalls.shutdown()])
      store.close()
    }
  })

  it('replans a fallback request from the frozen source view', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lens-agent-fallback-'))
    temporary.push(root)
    await mkdir(join(root, 'config'), { recursive: true })
    const configPath = join(root, 'config', 'lens.jsonc')
    const content = JSON.parse(await readFile(resolve('config/lens.jsonc'), 'utf8')) as Record<string, unknown>
    const providers = content.providers as Record<string, Record<string, unknown>>
    providers.fallback = {
      adapter: '@ai-sdk/openai',
      options: { apiKey: { env: 'OPENAI_API_KEY' } },
      models: {
        model: {
          contextWindowTokens: 200000,
          harnessProfile: 'fallback-profile'
        }
      }
    }
    content.modelHarnessProfiles = {
      'fallback-profile': testProfile(2, 'fallback-system-v2', 'Fallback profile system prompt.')
    }
    const roles = content.roles as { agent: Record<string, unknown> }
    roles.agent.providerRouting = { retryMaxAttempts: 1, fallback: ['fallback/model'] }
    await writeFile(configPath, JSON.stringify(content), 'utf8')
    const config = new ConfigRuntime(configPath)
    await config.loadInitial()
    const events = new EventBus({
      configDigest: config.activeDigest,
      pairDigest: 'sha256:test',
      runtimeContractDigest: 'sha256:test'
    }, config.current.sse)
    const store = new LensStore(
      openDatabase(resolve('.'), resolve(root, config.current.database.path)),
      events
    )
    const registry = new CapabilityRegistry()
    registerCoreCapabilities(registry, { store, workspaceRoot: root })
    const directCalls = new DirectCallRuntime(store, registry, root, config.current.concurrency)
    const requests: Readonly<Record<string, unknown>>[] = []
    const modelStream = ((options: Readonly<Record<string, unknown>>) => {
      requests.push(options)
      if (requests.length === 1) throw Object.assign(new Error('Primary Provider failure.'), { statusCode: 503 })
      let emitted = false
      const stream: AsyncIterable<Readonly<Record<string, unknown>>> = {
        [Symbol.asyncIterator](): AsyncIterator<Readonly<Record<string, unknown>>> {
          return {
            next: () => {
              if (emitted) return Promise.resolve({ done: true, value: undefined })
              emitted = true
              return Promise.resolve({ done: false, value: { type: 'text-delta', text: 'fallback done' } })
            }
          }
        }
      }
      return {
        stream,
        usage: Promise.resolve({ inputTokens: 1, outputTokens: 1 })
      } as unknown as ReturnType<typeof streamText>
    }) as unknown as typeof streamText
    const runtime = new AgentRuntime(store, config, registry, directCalls, events, root, modelStream)
    const previousApiKey = process.env.OPENAI_API_KEY
    process.env.OPENAI_API_KEY = 'test-key'
    try {
      const task = await store.createTask('Frozen sampling fallback')
      const agent = await store.createAgent({
        taskId: String(task.task_id), name: 'Agent',
        defaults: {
          model: config.current.roles.agent.model,
          modelReasoningEffort: config.current.roles.agent.modelReasoningEffort,
          policyPreset: config.current.roles.agent.policyPreset ?? 'Read'
        },
        definitions: registry.snapshotsForNewAgent()
      })
      await store.enqueueMessage({
        agentId: String(agent.agent_id), clientId: 'sha256:client',
        idempotencyKey: 'frozen-fallback-1', requestDigest: 'sha256:frozen-fallback-1',
        text: 'finish through fallback'
      })
      runtime.kick(String(agent.agent_id))
      await waitFor(() => store.runsPage(String(agent.agent_id)).items
        .some((run) => run.status === 'COMPLETED'))

      expect(requests).toHaveLength(2)
      expect(requests[0]?.system).not.toBe(requests[1]?.system)
      expect(requests[1]?.system).toBe('Fallback profile system prompt.')
      expect(requests[1]?.prompt).toBe(requests[0]?.prompt)
      expect(requests[1]?.providerOptions).toEqual({
        openai: { reasoningEffort: config.current.roles.agent.modelReasoningEffort }
      })
      const attempts = store.modelAttemptsForAgent(String(agent.agent_id)).items
      const details = attempts.map((attempt) => store.modelAttemptDetail(String(attempt.attempt_id), true))
      expect(attempts.map((attempt) => attempt.reason)).toEqual(['initial', 'fallback'])
      expect(details[1]).toMatchObject({
        context_revision: details[0]?.context_revision,
        context_high_water: details[0]?.context_high_water,
        schema_manifest_digest: details[0]?.schema_manifest_digest,
        provider_cache: { profile: { id: 'fallback-profile', version: 2 } }
      })
      expect(details[1]?.input_digest).not.toBe(details[0]?.input_digest)
    } finally {
      if (previousApiKey === undefined) delete process.env.OPENAI_API_KEY
      else process.env.OPENAI_API_KEY = previousApiKey
      await Promise.all([runtime.shutdown(), directCalls.shutdown()])
      store.close()
    }
  })

  it('uses a fresh config snapshot for the Round after Reactive Compaction', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lens-agent-reactive-config-'))
    temporary.push(root)
    await mkdir(join(root, 'config'), { recursive: true })
    const configPath = join(root, 'config', 'lens.jsonc')
    const content = JSON.parse(await readFile(resolve('config/lens.jsonc'), 'utf8')) as Record<string, unknown>
    content.compaction = { preservedSegmentBytes: 1, summaryMaxTokens: 8000 }
    const roles = content.roles as { agent: Record<string, unknown> }
    roles.agent.providerRouting = { retryMaxAttempts: 1, fallback: [] }
    await writeFile(configPath, JSON.stringify(content), 'utf8')
    const config = new ConfigRuntime(configPath)
    await config.loadInitial()
    const events = new EventBus({
      configDigest: config.activeDigest,
      pairDigest: 'sha256:test',
      runtimeContractDigest: 'sha256:test'
    }, config.current.sse)
    const store = new LensStore(
      openDatabase(resolve('.'), resolve(root, config.current.database.path)),
      events
    )
    const registry = new CapabilityRegistry()
    registerCoreCapabilities(registry, { store, workspaceRoot: root })
    const directCalls = new DirectCallRuntime(store, registry, root, config.current.concurrency)
    const requests: Readonly<Record<string, unknown>>[] = []
    const modelStream = ((options: Readonly<Record<string, unknown>>) => {
      requests.push(options)
      if (requests.length === 1) {
        let emitted = false
        const stream: AsyncIterable<Readonly<Record<string, unknown>>> = {
          [Symbol.asyncIterator](): AsyncIterator<Readonly<Record<string, unknown>>> {
            return {
              next: async () => {
                if (emitted) return { done: true, value: undefined }
                emitted = true
                const updated = structuredClone(content)
                configuredRoleModel(updated).harnessProfile = 'hot-profile'
                configuredRoleModel(updated, 'compactor').harnessProfile = 'hot-profile'
                updated.modelHarnessProfiles = {
                  'hot-profile': testProfile(2, 'hot-system-v2', 'Hot-loaded profile system prompt.')
                }
                await writeFile(configPath, JSON.stringify(updated), 'utf8')
                await config.reloadFromDisk()
                throw Object.assign(new Error('Prompt exceeds the context window.'), {
                  statusCode: 400,
                  responseBody: '{"error":{"code":"context_length_exceeded"}}'
                })
              }
            }
          }
        }
        const response = { stream, usage: Promise.resolve({ inputTokens: 1, outputTokens: 1 }) }
        return response as unknown as ReturnType<typeof streamText>
      }
      if (requests.length === 2) {
        const textStream: AsyncIterable<string> = {
          [Symbol.asyncIterator](): AsyncIterator<string> {
            let emitted = false
            return {
              next: () => {
                if (emitted) return Promise.resolve({ done: true, value: undefined })
                emitted = true
                return Promise.resolve({ done: false, value: 'Compacted context.' })
              }
            }
          }
        }
        const response = { textStream, usage: Promise.resolve({ inputTokens: 1, outputTokens: 1 }) }
        return response as unknown as ReturnType<typeof streamText>
      }
      let emitted = false
      const stream: AsyncIterable<Readonly<Record<string, unknown>>> = {
        [Symbol.asyncIterator](): AsyncIterator<Readonly<Record<string, unknown>>> {
          return {
            next: () => {
              if (emitted) return Promise.resolve({ done: true, value: undefined })
              emitted = true
              return Promise.resolve({ done: false, value: { type: 'text-delta', text: 'reactive done' } })
            }
          }
        }
      }
      const response = { stream, usage: Promise.resolve({ inputTokens: 1, outputTokens: 1 }) }
      return response as unknown as ReturnType<typeof streamText>
    }) as unknown as typeof streamText
    const runtime = new AgentRuntime(store, config, registry, directCalls, events, root, modelStream)
    const previousApiKey = process.env.OPENAI_API_KEY
    process.env.OPENAI_API_KEY = 'test-key'
    try {
      const task = await store.createTask('Reactive config snapshot')
      const agent = await store.createAgent({
        taskId: String(task.task_id), name: 'Agent', initialPrompt: 'older context',
        defaults: {
          model: config.current.roles.agent.model,
          modelReasoningEffort: config.current.roles.agent.modelReasoningEffort,
          policyPreset: config.current.roles.agent.policyPreset ?? 'Read'
        },
        definitions: registry.snapshotsForNewAgent()
      })
      await store.enqueueMessage({
        agentId: String(agent.agent_id), clientId: 'sha256:client',
        idempotencyKey: 'reactive-config-1', requestDigest: 'sha256:reactive-config-1',
        text: 'continue after compaction'
      })
      runtime.kick(String(agent.agent_id))
      await waitFor(() => store.runsPage(String(agent.agent_id)).items
        .some((run) => run.status === 'COMPLETED'))

      expect(requests).toHaveLength(3)
      expect(requests[0]?.system).not.toBe('Hot-loaded profile system prompt.')
      expect(requests[2]?.system).toBe('Hot-loaded profile system prompt.')
      const agentAttempts = store.modelAttemptsForAgent(String(agent.agent_id)).items
        .map((attempt) => store.modelAttemptDetail(String(attempt.attempt_id), true) as {
          readonly summary: Readonly<Record<string, unknown>>
          readonly input_digest: string
          readonly source_digest: string
          readonly profile_digest: string
          readonly provider_request_digest: string
          readonly preparation_digest: string
          readonly context_projection_digest: string
          readonly tool_order_digest: null
          readonly provider_cache: Readonly<Record<string, unknown>>
        })
        .filter((attempt) => attempt.summary.attempt_kind === 'agent')
      expect(agentAttempts.map((attempt) => attempt.summary.reason)).toEqual(['initial', 'reactive_compaction'])
      const reactive = agentAttempts[1]
      if (reactive === undefined) throw new Error('Missing Reactive Compaction ModelAttempt.')
      expect(reactive.provider_cache).toMatchObject({ profile: { id: 'hot-profile', version: 2 } })
      const compaction = store.modelAttemptsForAgent(String(agent.agent_id)).items
        .map((attempt) => store.modelAttemptDetail(String(attempt.attempt_id), true) as {
          readonly summary: Readonly<Record<string, unknown>>
          readonly input_digest: string
          readonly source_digest: string
          readonly profile_digest: string
          readonly provider_request_digest: string
          readonly preparation_digest: string
          readonly context_projection_digest: string
          readonly tool_order_digest: null
          readonly provider_cache: Readonly<Record<string, unknown>>
        })
        .find((attempt) => attempt.summary.attempt_kind === 'compaction')
      if (compaction === undefined) throw new Error('Missing Compaction ModelAttempt.')
      expect(requests[1]?.system).toContain('Hot-loaded profile system prompt.')
      expect(compaction.provider_cache).toMatchObject({
        request_fingerprint: compaction.input_digest,
        profile: { id: 'hot-profile', version: 2 }
      })
      expectPreparationDigest(compaction)
    } finally {
      if (previousApiKey === undefined) delete process.env.OPENAI_API_KEY
      else process.env.OPENAI_API_KEY = previousApiKey
      await Promise.all([runtime.shutdown(), directCalls.shutdown()])
      store.close()
    }
  })

  it('retries Auto Review in process without persisting ModelAttempts', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lens-auto-review-'))
    temporary.push(root)
    await mkdir(join(root, 'config'), { recursive: true })
    const configPath = join(root, 'config', 'lens.jsonc')
    const content = JSON.parse(await readFile(resolve('config/lens.jsonc'), 'utf8')) as Record<string, unknown>
    const roles = content.roles as { agent: Record<string, unknown>; 'auto-review': Record<string, unknown> }
    roles.agent.policyPreset = 'Review'
    roles['auto-review'].providerRouting = { retryMaxAttempts: 2, fallback: [] }
    content.autoReview = { timeoutMs: 50, goalMaxBytes: 32768 }
    ;(content.policyPresets as Record<string, unknown>).Review = {
      capabilities: { capability_search: 'auto_approve' }
    }
    await writeFile(configPath, JSON.stringify(content), 'utf8')
    const config = new ConfigRuntime(configPath)
    await config.loadInitial()
    const events = new EventBus({
      configDigest: config.activeDigest, pairDigest: 'sha256:test', runtimeContractDigest: 'sha256:test'
    }, config.current.sse)
    const store = new LensStore(openDatabase(resolve('.'), resolve(root, config.current.database.path)), events)
    const registry = new CapabilityRegistry()
    registerCoreCapabilities(registry, { store, workspaceRoot: root })
    const directCalls = new DirectCallRuntime(store, registry, root, config.current.concurrency)
    let agentRequests = 0
    let reviewRequests = 0
    const modelStream = ((options: Readonly<Record<string, unknown>>) => {
      if (options.output !== undefined) {
        reviewRequests += 1
        if (reviewRequests === 1) {
          throw Object.assign(new Error('Temporary Auto Review failure.'), { statusCode: 503 })
        }
        if (reviewRequests === 3) {
          return {
            textStream: {
              [Symbol.asyncIterator](): AsyncIterator<string> {
                return {
                  next: () => new Promise<IteratorResult<string>>(() => {})
                }
              }
            },
            output: new Promise<never>(() => {})
          } as unknown as ReturnType<typeof streamText>
        }
        return {
          textStream: (async function* () { yield await Promise.resolve('approve') })(),
          output: Promise.resolve({ decision: 'approve', reason: 'The call advances the goal.' })
        } as unknown as ReturnType<typeof streamText>
      }
      agentRequests += 1
      const stream = agentRequests % 2 === 1
        ? (async function* () {
            yield await Promise.resolve({ type: 'tool-input-start', id: 'review-call', toolName: 'capability_search' })
            yield await Promise.resolve({
              type: 'tool-call', toolCallId: 'review-call', toolName: 'capability_search',
              input: { query: 'capability_search' }
            })
          })()
        : (async function* () { yield await Promise.resolve({ type: 'text-delta', text: 'done' }) })()
      return {
        stream,
        usage: Promise.resolve({ inputTokens: 1, outputTokens: 1, inputTokenDetails: {} })
      } as unknown as ReturnType<typeof streamText>
    }) as unknown as typeof streamText
    const runtime = new AgentRuntime(store, config, registry, directCalls, events, root, modelStream)
    const previousApiKey = process.env.OPENAI_API_KEY
    process.env.OPENAI_API_KEY = 'test-key'
    try {
      const task = await store.createTask('Policy Auto Review')
      const agent = await store.createAgent({
        taskId: String(task.task_id), name: 'Agent',
        defaults: {
          model: config.current.roles.agent.model,
          modelReasoningEffort: config.current.roles.agent.modelReasoningEffort,
          policyPreset: config.current.roles.agent.policyPreset ?? 'Review'
        },
        definitions: registry.snapshotsForNewAgent()
      })
      await store.enqueueMessage({
        agentId: String(agent.agent_id), clientId: 'sha256:client',
        idempotencyKey: 'auto-review-1', requestDigest: 'sha256:auto-review-1',
        text: 'Find the capability.'
      })
      runtime.kick(String(agent.agent_id))
      await waitFor(() => store.callsPage('llm').items.some((call) => call.auto_review_passed === true))

      expect(reviewRequests).toBe(2)
      expect(store.callsPage('llm').items[0]).toMatchObject({ auto_review_passed: true })
      expect(store.database.prepare(
        "SELECT count(*) FROM model_attempts WHERE attempt_kind NOT IN ('agent','compaction')"
      ).pluck().get()).toBe(0)

      await waitFor(() => store.callsPage('llm').items.some((call) => call.state === 'YIELDED'))
      runtime.kick(String(agent.agent_id))
      await waitFor(() => store.runsPage(String(agent.agent_id)).items.some((run) => run.status === 'COMPLETED'))
      await store.enqueueMessage({
        agentId: String(agent.agent_id), clientId: 'sha256:client',
        idempotencyKey: 'auto-review-timeout-1', requestDigest: 'sha256:auto-review-timeout-1',
        text: 'Review another capability call.'
      })
      runtime.kick(String(agent.agent_id))
      await waitFor(() => store.callsPage('llm').items.some((call) => call.auto_review_passed === false))
      expect(reviewRequests).toBe(3)
      expect(store.callsPage('llm').items).toEqual(expect.arrayContaining([
        expect.objectContaining({ state: 'WAITING_USER', auto_review_passed: false })
      ]))
    } finally {
      if (previousApiKey === undefined) delete process.env.OPENAI_API_KEY
      else process.env.OPENAI_API_KEY = previousApiKey
      await Promise.all([runtime.shutdown(), directCalls.shutdown()])
      store.close()
    }
  })

  it('persists the Call before an Auto Review model initialization failure', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lens-auto-review-init-failure-'))
    temporary.push(root)
    await mkdir(join(root, 'config'), { recursive: true })
    const configPath = join(root, 'config', 'lens.jsonc')
    const content = JSON.parse(await readFile(resolve('config/lens.jsonc'), 'utf8')) as Record<string, unknown>
    const providers = content.providers as Record<string, unknown>
    providers.broken = {
      adapter: '@ai-sdk/openai',
      options: { apiKey: { env: 'MISSING_AUTO_REVIEW_API_KEY' } },
      models: { reviewer: { contextWindowTokens: 100000 } }
    }
    const roles = content.roles as { agent: Record<string, unknown>; 'auto-review': Record<string, unknown> }
    roles.agent.policyPreset = 'ReviewInitFailure'
    roles['auto-review'].model = 'broken/reviewer'
    roles['auto-review'].providerRouting = { retryMaxAttempts: 1, fallback: [] }
    ;(content.policyPresets as Record<string, unknown>).ReviewInitFailure = {
      capabilities: { capability_search: 'auto_approve' }
    }
    await writeFile(configPath, JSON.stringify(content), 'utf8')
    const config = new ConfigRuntime(configPath)
    await config.loadInitial()
    const events = new EventBus({
      configDigest: config.activeDigest, pairDigest: 'sha256:test', runtimeContractDigest: 'sha256:test'
    }, config.current.sse)
    const store = new LensStore(openDatabase(resolve('.'), resolve(root, config.current.database.path)), events)
    const registry = new CapabilityRegistry()
    registerCoreCapabilities(registry, { store, workspaceRoot: root })
    const directCalls = new DirectCallRuntime(store, registry, root, config.current.concurrency)
    let providerRequests = 0
    const modelStream = ((options: Readonly<Record<string, unknown>>) => {
      providerRequests += 1
      if (options.output !== undefined) throw new Error('Auto Review must fail before Provider dispatch.')
      return {
        stream: (async function* () {
          yield await Promise.resolve({
            type: 'tool-input-start', id: 'review-init-call', toolName: 'capability_search'
          })
          yield await Promise.resolve({
            type: 'tool-call', toolCallId: 'review-init-call', toolName: 'capability_search',
            input: { query: 'capability_search' }
          })
        })(),
        usage: Promise.resolve({ inputTokens: 1, outputTokens: 1 })
      } as unknown as ReturnType<typeof streamText>
    }) as unknown as typeof streamText
    const runtime = new AgentRuntime(store, config, registry, directCalls, events, root, modelStream)
    const previousApiKey = process.env.OPENAI_API_KEY
    const previousReviewApiKey = process.env.MISSING_AUTO_REVIEW_API_KEY
    process.env.OPENAI_API_KEY = 'test-key'
    delete process.env.MISSING_AUTO_REVIEW_API_KEY
    try {
      const task = await store.createTask('Auto Review initialization failure')
      const agent = await store.createAgent({
        taskId: String(task.task_id), name: 'Agent',
        defaults: {
          model: config.current.roles.agent.model,
          modelReasoningEffort: config.current.roles.agent.modelReasoningEffort,
          policyPreset: 'ReviewInitFailure'
        },
        definitions: registry.snapshotsForNewAgent()
      })
      await store.enqueueMessage({
        agentId: String(agent.agent_id), clientId: 'sha256:client',
        idempotencyKey: 'review-init-failure-1', requestDigest: 'sha256:review-init-failure-1',
        text: 'Create a reviewed Call.'
      })
      runtime.kick(String(agent.agent_id))
      await waitFor(() => store.callsPage('llm').items.some((call) => call.auto_review_passed === false))

      expect(providerRequests).toBe(1)
      expect(store.callsPage('llm').items).toEqual([
        expect.objectContaining({
          requested_capability: 'capability_search',
          state: 'WAITING_USER',
          auto_review_passed: false
        })
      ])
    } finally {
      if (previousApiKey === undefined) delete process.env.OPENAI_API_KEY
      else process.env.OPENAI_API_KEY = previousApiKey
      if (previousReviewApiKey === undefined) delete process.env.MISSING_AUTO_REVIEW_API_KEY
      else process.env.MISSING_AUTO_REVIEW_API_KEY = previousReviewApiKey
      await Promise.all([runtime.shutdown(), directCalls.shutdown()])
      store.close()
    }
  })

  it('fails a persisted Call before Adapter execution when its Policy mapping is missing', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lens-policy-missing-'))
    temporary.push(root)
    await mkdir(join(root, 'config'), { recursive: true })
    const configPath = join(root, 'config', 'lens.jsonc')
    const content = JSON.parse(await readFile(resolve('config/lens.jsonc'), 'utf8')) as Record<string, unknown>
    const roles = content.roles as { agent: Record<string, unknown> }
    roles.agent.policyPreset = 'NoCapabilityPolicy'
    ;(content.policyPresets as Record<string, unknown>).NoCapabilityPolicy = { capabilities: {} }
    await writeFile(configPath, JSON.stringify(content), 'utf8')
    const config = new ConfigRuntime(configPath)
    await config.loadInitial()
    const events = new EventBus({
      configDigest: config.activeDigest, pairDigest: 'sha256:test', runtimeContractDigest: 'sha256:test'
    }, config.current.sse)
    const store = new LensStore(openDatabase(resolve('.'), resolve(root, config.current.database.path)), events)
    const registry = new CapabilityRegistry()
    registerCoreCapabilities(registry, { store, workspaceRoot: root })
    const directCalls = new DirectCallRuntime(store, registry, root, config.current.concurrency)
    let providerRequests = 0
    const modelStream = (() => {
      providerRequests += 1
      if (providerRequests === 1) {
        return {
          stream: (async function* () {
            yield await Promise.resolve({
              type: 'tool-input-start', id: 'missing-policy-call', toolName: 'capability_search'
            })
            yield await Promise.resolve({
              type: 'tool-call', toolCallId: 'missing-policy-call', toolName: 'capability_search',
              input: { query: 'capability_search' }
            })
          })(),
          usage: Promise.resolve({ inputTokens: 1, outputTokens: 1 })
        } as unknown as ReturnType<typeof streamText>
      }
      return {
        stream: (async function* () {
          yield await Promise.resolve({ type: 'text-delta', text: 'done' })
        })(),
        usage: Promise.resolve({ inputTokens: 1, outputTokens: 1 })
      } as unknown as ReturnType<typeof streamText>
    }) as unknown as typeof streamText
    const runtime = new AgentRuntime(store, config, registry, directCalls, events, root, modelStream)
    directCalls.setAgentReadyHandler((agentId) => runtime.kick(agentId))
    const previousApiKey = process.env.OPENAI_API_KEY
    process.env.OPENAI_API_KEY = 'test-key'
    try {
      const task = await store.createTask('Missing Policy mapping')
      const agent = await store.createAgent({
        taskId: String(task.task_id), name: 'Agent',
        defaults: {
          model: config.current.roles.agent.model,
          modelReasoningEffort: config.current.roles.agent.modelReasoningEffort,
          policyPreset: 'NoCapabilityPolicy'
        },
        definitions: registry.snapshotsForNewAgent()
      })
      const enqueued = await store.enqueueMessage({
        agentId: String(agent.agent_id), clientId: 'sha256:client',
        idempotencyKey: 'missing-policy-1', requestDigest: 'sha256:missing-policy-1', text: 'search'
      })
      runtime.kick(String(agent.agent_id))
      await waitFor(() => store.runsPage(String(agent.agent_id)).items.some((run) =>
        run.run_id === enqueued.run_id && run.status === 'COMPLETED'))

      const call = store.callsPage('llm').items[0]
      if (call === undefined) throw new Error('Missing failed Call.')
      expect(call).toMatchObject({ state: 'YIELDED', outcome: 'failed', error_code: 'POLICY_PRESET_MISSING' })
      const detail = store.callDetail(String(call.call_id))
      expect(store.resultDocument(String(detail.result_id))).toMatchObject({
        outcome: 'failed', structured: { error_code: 'POLICY_PRESET_MISSING' }
      })
      expect(providerRequests).toBe(2)
    } finally {
      if (previousApiKey === undefined) delete process.env.OPENAI_API_KEY
      else process.env.OPENAI_API_KEY = previousApiKey
      await Promise.all([runtime.shutdown(), directCalls.shutdown()])
      store.close()
    }
  })

  it('uses the Subagent Runtime Role defaults and intersects its Assignment with the Parent', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lens-subagent-role-'))
    temporary.push(root)
    await mkdir(join(root, 'config'), { recursive: true })
    const configPath = join(root, 'config', 'lens.jsonc')
    const content = JSON.parse(await readFile(resolve('config/lens.jsonc'), 'utf8')) as Record<string, unknown>
    const providers = content.providers as Record<string, Record<string, unknown>>
    const openai = providers.openai
    if (openai === undefined) throw new Error('Missing Provider fixture.')
    ;(openai.models as Record<string, unknown>).subagent = { contextWindowTokens: 100000 }
    const roles = content.roles as { subagent: Record<string, unknown> }
    roles.subagent.model = 'openai/subagent'
    roles.subagent.modelReasoningEffort = 'high'
    roles.subagent.policyPreset = 'Child'
    ;(content.policyPresets as Record<string, unknown>).Child = {
      capabilities: { capability_search: 'read_only' }
    }
    await writeFile(configPath, JSON.stringify(content), 'utf8')
    const config = new ConfigRuntime(configPath)
    await config.loadInitial()
    const events = new EventBus({
      configDigest: config.activeDigest, pairDigest: 'sha256:test', runtimeContractDigest: 'sha256:test'
    }, config.current.sse)
    const store = new LensStore(openDatabase(resolve('.'), resolve(root, config.current.database.path)), events)
    const registry = new CapabilityRegistry()
    registerCoreCapabilities(registry, { store, workspaceRoot: root })
    const directCalls = new DirectCallRuntime(store, registry, root, config.current.concurrency)
    const runtime = new AgentRuntime(store, config, registry, directCalls, events, root)
    try {
      const task = await store.createTask('Subagent Role defaults')
      const parent = await store.createAgent({
        taskId: String(task.task_id), name: 'Parent',
        defaults: { model: 'openai/gpt-5', modelReasoningEffort: 'low', policyPreset: 'Read' },
        definitions: registry.allSnapshots()
      })
      const created = await runtime.createSubagent({
        parentAgentId: String(parent.agent_id), name: 'Child', forkContext: 'none', initialMessage: 'start'
      })
      const child = created.agent as Readonly<Record<string, unknown>>
      expect(child).toMatchObject({
        model_reference: 'openai/subagent', model_reasoning_effort: 'high', policy_preset: 'Child'
      })
      const parentIds = new Set(store.agentCapabilities(String(parent.agent_id), 'assigned').items
        .map((item) => item.capability_id))
      const childIds = store.agentCapabilities(String(child.agent_id), 'assigned').items
        .map((item) => item.capability_id)
      expect(childIds.every((capabilityId) => parentIds.has(capabilityId))).toBe(true)
      expect(childIds).not.toContain('command_run')
    } finally {
      await Promise.all([runtime.shutdown(), directCalls.shutdown()])
      store.close()
    }
  })
})

function oneItemStream<T>(value: T): AsyncIterable<T> {
  return {
    [Symbol.asyncIterator](): AsyncIterator<T> {
      let emitted = false
      return {
        next: () => {
          if (emitted) return Promise.resolve({ done: true, value: undefined })
          emitted = true
          return Promise.resolve({ done: false, value })
        }
      }
    }
  }
}

function expectPreparationDigest(detail: Readonly<Record<string, unknown>>): void {
  const metadata = detail.preparation_metadata as Readonly<Record<string, unknown>>
  const strategy = {
    id: metadata.context_processing_strategy_id,
    version: metadata.context_processing_strategy_version,
    input_digest: metadata.context_processing_strategy_input_digest,
    output_digest: metadata.context_processing_strategy_output_digest
  }
  expect(metadata).toMatchObject({
    compiler_id: 'lens-provider-request-compiler',
    compiler_version: 1,
    context_processing_strategy_id: 'core.identity',
    context_processing_strategy_version: '1',
    context_processing_strategy_input_digest: detail.context_projection_digest,
    context_processing_strategy_output_digest: detail.context_projection_digest,
    context_projection_digest: detail.context_projection_digest
  })
  expect(metadata.context_budget_plan_digest).toBe(digestJson({
    version: 'context-budget-plan-v1',
    plan: detail.context_budget_plan
  }))
  expect(metadata.token_estimate_digest).toBe(digestJson({
    version: 'token-estimate-metadata-v1',
    estimate: detail.token_estimate
  }))
  expect(metadata.schema_manifest_digest ?? null).toBe(detail.schema_manifest_digest)
  expect(detail.preparation_digest).toBe(digestJson({
    version: 'prepared-model-attempt-v1',
    source_digest: detail.source_digest,
    config_digest: metadata.config_digest,
    profile_digest: detail.profile_digest,
    compiler: { id: metadata.compiler_id, version: metadata.compiler_version },
    agent_ir_digest: metadata.agent_ir_digest ?? null,
    executive_snapshot_digest: (metadata.executive as Readonly<Record<string, unknown>> | undefined)
      ?.snapshot_digest ?? null,
    capability_catalog_digest: metadata.capability_catalog_digest ?? null,
    schema_manifest_digest: detail.schema_manifest_digest,
    tool_order_digest: detail.tool_order_digest,
    context_projection_digest: detail.context_projection_digest,
    context_budget_plan_digest: metadata.context_budget_plan_digest,
    work_context_revision: detail.work_context_revision,
    work_context_digest: detail.work_context_digest,
    request_context_frame_digest: detail.request_context_frame_digest,
    token_estimate_digest: metadata.token_estimate_digest,
    context_processing_strategy: strategy,
    provider_request_digest: detail.provider_request_digest,
    request_fingerprint: detail.input_digest
  }))
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for the Agent Runtime.')
    await new Promise((resolveWait) => setTimeout(resolveWait, 10))
  }
}

function testProfile(version: number, sourceVersion: string, content: string): Readonly<Record<string, unknown>> {
  return {
    version,
    systemPrompt: { sourceVersion, content, container: 'system' },
    context: {
      segmentOrder: [
        'stable_core', 'stable_instructions', 'capability_catalog', 'capability_instructions',
        'tool_schemas', 'runtime_environment', 'effective_context', 'pending_input'
      ],
      preserveProviderVisibleOrder: true,
      allowExternalTransforms: false
    },
    semantics: {
      reasoningStateRoundTrip: 'optional',
      thinkingContinuation: 'optional',
      toolResultOrder: 'call_ordinal',
      structuredOutput: 'supported',
      toolDescriptionStyle: 'concise',
      recoveryConstraints: { partialResponseResume: 'forbidden', preserveReasoningState: true }
    },
    effort: { allowed: ['low', 'medium', 'high'], default: 'medium' },
    cache: {
      enabledByDefault: true,
      minimumEligiblePrefixTokens: 1024,
      maximumBreakpoints: 4,
      segmentStability: {}
    }
  }
}
