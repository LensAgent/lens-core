import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { streamText } from 'ai'
import { Type } from '@sinclair/typebox'
import { afterEach, describe, expect, it } from 'vitest'
import { AgentRuntime } from '../../apps/server/src/modules/agent/runtime.js'
import { createCapabilityAdapterManifest } from '../../apps/server/src/modules/adapters/manifests.js'
import { registerCoreCapabilities } from '../../apps/server/src/modules/capability/core.js'
import { CapabilityRegistry } from '../../apps/server/src/modules/capability/registry.js'
import { ConfigRuntime } from '../../apps/server/src/modules/config/runtime.js'
import { EventBus } from '../../apps/server/src/modules/events/event-bus.js'
import { DirectCallRuntime } from '../../apps/server/src/modules/execution/direct-call-runtime.js'
import { openDatabase } from '../../apps/server/src/modules/store/database.js'
import { LensStore } from '../../apps/server/src/modules/store/store.js'

const temporary: string[] = []

afterEach(async () => {
  await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

describe('Agent Runtime cancellation', () => {
  it('aborts the Provider stream only after the Run cancellation commits', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lens-agent-cancel-'))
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
    const store = new LensStore(
      openDatabase(resolve('.'), resolve(root, config.current.database.path)),
      events
    )
    const registry = new CapabilityRegistry()
    registerCoreCapabilities(registry, { store, workspaceRoot: root })
    const directCalls = new DirectCallRuntime(store, registry, root, config.current.concurrency)
    let startedResolve: ((signal: AbortSignal) => void) | undefined
    const started = new Promise<AbortSignal>((resolveStarted) => { startedResolve = resolveStarted })
    const modelStream = ((options: { readonly abortSignal?: AbortSignal }) => {
      const signal = options.abortSignal
      if (signal === undefined) throw new TypeError('Expected an AbortSignal.')
      startedResolve?.(signal)
      const stream: AsyncIterable<never> = {
        [Symbol.asyncIterator](): AsyncIterator<never> {
          return {
            next: async () => new Promise<IteratorResult<never>>((_, reject) => {
              const rejectAborted = (): void => reject(new Error('Provider stream aborted.'))
              if (signal.aborted) rejectAborted()
              else signal.addEventListener('abort', rejectAborted, { once: true })
            })
          }
        }
      }
      return { stream, usage: Promise.resolve({}) } as unknown as ReturnType<typeof streamText>
    }) as unknown as typeof streamText
    const runtime = new AgentRuntime(
      store, config, registry, directCalls, events, root, modelStream
    )
    const previousApiKey = process.env.OPENAI_API_KEY
    process.env.OPENAI_API_KEY = 'test-key'
    try {
      const task = await store.createTask('Provider cancellation')
      const agent = await store.createAgent({
        taskId: String(task.task_id), name: 'Agent',
        defaults: {
          model: config.current.roles.agent.model,
          modelReasoningEffort: config.current.roles.agent.modelReasoningEffort,
          policyPreset: config.current.roles.agent.policyPreset ?? 'Read'
        },
        definitions: registry.snapshotsForNewAgent()
      })
      const enqueued = await store.enqueueMessage({
        agentId: String(agent.agent_id), clientId: 'sha256:client',
        idempotencyKey: 'provider-cancel-1', requestDigest: 'sha256:provider-cancel-1',
        text: 'wait for cancellation'
      })
      runtime.kick(String(agent.agent_id))
      const signal = await Promise.race([
        started,
        new Promise<never>((_, reject) => setTimeout(
          () => reject(new Error('Provider stream did not start.')), 2000
        ))
      ])
      expect(signal.aborted).toBe(false)
      const activeRun = store.runsPage(String(agent.agent_id)).items[0] as
        Readonly<Record<string, unknown>>

      const cancelled = await store.cancelRun(
        String(agent.agent_id), String(enqueued.run_id), Number(activeRun.revision)
      )
      expect(signal.aborted).toBe(false)
      expect(cancelled.run).toMatchObject({ status: 'CANCELLED' })
      runtime.abortAttempts(cancelled.activeAttemptIds)

      expect(signal.aborted).toBe(true)
      await runtime.shutdown()
      expect(store.modelAttemptDetail(cancelled.activeAttemptIds[0] ?? '', false))
        .toMatchObject({ status: 'CANCELLED' })
    } finally {
      if (previousApiKey === undefined) delete process.env.OPENAI_API_KEY
      else process.env.OPENAI_API_KEY = previousApiKey
      await Promise.all([runtime.shutdown(), directCalls.shutdown()])
      store.close()
    }
  })

  it('aborts executing Calls and Auto Review after a model stream failure commits', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lens-agent-stream-failure-'))
    temporary.push(root)
    await mkdir(join(root, 'config'), { recursive: true })
    const configPath = join(root, 'config', 'lens.jsonc')
    const content = JSON.parse(await readFile(resolve('config/lens.jsonc'), 'utf8')) as Record<string, unknown>
    const roles = content.roles as { agent: Record<string, unknown> }
    roles.agent.policyPreset = 'FailureTest'
    ;(content.policyPresets as Record<string, unknown>).FailureTest = {
      capabilities: { blocking_test: 'read_only', capability_search: 'auto_approve' }
    }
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
    let workerCallAtAbort: Readonly<Record<string, unknown>> | undefined
    let reviewCallAtAbort: Readonly<Record<string, unknown>> | undefined
    let workerStartedResolve: ((signal: AbortSignal) => void) | undefined
    const workerStarted = new Promise<AbortSignal>((resolveStarted) => { workerStartedResolve = resolveStarted })
    let workerAbortedResolve: (() => void) | undefined
    const workerAborted = new Promise<void>((resolveAborted) => { workerAbortedResolve = resolveAborted })
    let releaseWorker: (() => void) | undefined
    const blockingDefinition = {
      id: 'blocking_test', version: '1', name: 'Blocking test', kind: 'function',
      shortDescription: 'Block until cancellation.', searchHints: [], loadMode: 'eager',
      modelSurfaces: ['callable_schema'], inputSchema: Type.Object({}, { additionalProperties: false }),
      adapterId: 'test.blocking', staticEffectScope: 'read_only',
      concurrencyAnalyzerId: 'core.read-only', defaultAssignment: 'all_new_agents',
      timeoutMs: 5000, outputLimitBytes: 1000
    } as const
    registry.register(blockingDefinition, {
      execute(_input, signal) {
        workerStartedResolve?.(signal)
        return new Promise((resolveExecution) => {
          releaseWorker = () => resolveExecution({ text: 'settled after abort' })
          const markAborted = (): void => {
            workerCallAtAbort = store.callsPage('llm').items
              .find((call) => call.requested_capability === 'blocking_test')
            workerAbortedResolve?.()
          }
          if (signal.aborted) markAborted()
          else signal.addEventListener('abort', markAborted, { once: true })
        })
      }
    }, createCapabilityAdapterManifest(blockingDefinition))
    const directCalls = new DirectCallRuntime(store, registry, root, config.current.concurrency)
    let reviewStartedResolve: ((signal: AbortSignal) => void) | undefined
    const reviewStarted = new Promise<AbortSignal>((resolveStarted) => { reviewStartedResolve = resolveStarted })
    const modelStream = ((options: {
      readonly abortSignal?: AbortSignal
      readonly output?: unknown
    }) => {
      const signal = options.abortSignal
      if (signal === undefined) throw new TypeError('Expected an AbortSignal.')
      if (options.output !== undefined) {
        reviewStartedResolve?.(signal)
        const captureReviewState = (): void => {
          reviewCallAtAbort = store.callsPage('llm').items
            .find((call) => call.requested_capability === 'capability_search')
        }
        if (signal.aborted) captureReviewState()
        else signal.addEventListener('abort', captureReviewState, { once: true })
        return {
          textStream: blockingStream(signal, 'Auto Review aborted.'),
          output: new Promise<never>(() => {})
        } as unknown as ReturnType<typeof streamText>
      }
      const stream = (async function* () {
        yield { type: 'tool-input-start', id: 'blocking-call', toolName: 'blocking_test' }
        yield { type: 'tool-call', toolCallId: 'blocking-call', toolName: 'blocking_test', input: {} }
        yield { type: 'tool-input-start', id: 'review-call', toolName: 'capability_search' }
        yield {
          type: 'tool-call', toolCallId: 'review-call', toolName: 'capability_search',
          input: { query: 'blocking_test' }
        }
        await Promise.all([workerStarted, reviewStarted])
        throw new Error('Agent stream failed after Calls started.')
      })()
      return {
        stream,
        usage: Promise.resolve({ inputTokens: 1, outputTokens: 1 })
      } as unknown as ReturnType<typeof streamText>
    }) as unknown as typeof streamText
    const runtime = new AgentRuntime(store, config, registry, directCalls, events, root, modelStream)
    const previousApiKey = process.env.OPENAI_API_KEY
    process.env.OPENAI_API_KEY = 'test-key'
    try {
      const task = await store.createTask('Stream failure cancellation')
      const agent = await store.createAgent({
        taskId: String(task.task_id), name: 'Agent',
        defaults: {
          model: config.current.roles.agent.model,
          modelReasoningEffort: config.current.roles.agent.modelReasoningEffort,
          policyPreset: 'FailureTest'
        },
        definitions: registry.snapshotsForNewAgent()
      })
      await store.enqueueMessage({
        agentId: String(agent.agent_id), clientId: 'sha256:client',
        idempotencyKey: 'stream-failure-1', requestDigest: 'sha256:stream-failure-1',
        text: 'Start both Calls, then fail.'
      })
      runtime.kick(String(agent.agent_id))
      const signals = await withTimeout(Promise.all([workerStarted, reviewStarted]))
      await withTimeout(Promise.all(signals.map(waitForAbort)))
      await withTimeout(workerAborted)

      expect(signals.every((signal) => signal.aborted)).toBe(true)
      expect(workerCallAtAbort).toMatchObject({
        state: 'COMPLETED', outcome: 'interrupted', outcome_unknown: true
      })
      expect(reviewCallAtAbort).toMatchObject({
        state: 'COMPLETED', outcome: 'cancelled', auto_review_passed: false
      })
      const calls = store.callsPage('llm').items
      expect(calls).toEqual(expect.arrayContaining([
        expect.objectContaining({
          requested_capability: 'blocking_test', state: 'COMPLETED',
          outcome: 'interrupted', outcome_unknown: true
        }),
        expect.objectContaining({
          requested_capability: 'capability_search', state: 'COMPLETED',
          outcome: 'cancelled', auto_review_passed: false
        })
      ]))
      const blockingCall = calls.find((call) => call.requested_capability === 'blocking_test')
      expect(blockingCall).toBeDefined()
      expect(directCalls.unconfirmedCallIds()).toContain(blockingCall?.call_id)
      releaseWorker?.()
      await withTimeout(waitUntil(() => !directCalls.unconfirmedCallIds().includes(String(blockingCall?.call_id))))
    } finally {
      releaseWorker?.()
      if (previousApiKey === undefined) delete process.env.OPENAI_API_KEY
      else process.env.OPENAI_API_KEY = previousApiKey
      await Promise.all([runtime.shutdown(), directCalls.shutdown()])
      store.close()
    }
  })
})

function blockingStream(signal: AbortSignal, message: string): AsyncIterable<string> {
  return {
    [Symbol.asyncIterator](): AsyncIterator<string> {
      return {
        next: () => new Promise<IteratorResult<string>>((_, reject) => {
          const rejectAborted = (): void => reject(new Error(message))
          if (signal.aborted) rejectAborted()
          else signal.addEventListener('abort', rejectAborted, { once: true })
        })
      }
    }
  }
}

function waitForAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolveAborted) => signal.addEventListener('abort', () => resolveAborted(), { once: true }))
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs = 2000): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => setTimeout(
      () => reject(new Error('Timed out waiting for cancellation.')), timeoutMs
    ))
  ])
}

async function waitUntil(predicate: () => boolean): Promise<void> {
  while (!predicate()) await new Promise((resolveWait) => setTimeout(resolveWait, 5))
}
