import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { streamText } from 'ai'
import { afterEach, describe, expect, it } from 'vitest'
import { AgentRuntime } from '../../apps/server/src/modules/agent/runtime.js'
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
          model: config.current.modelRoles.default,
          modelReasoningEffort: config.current.defaults.modelReasoningEffort,
          policyPreset: config.current.defaults.policyPreset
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
})
