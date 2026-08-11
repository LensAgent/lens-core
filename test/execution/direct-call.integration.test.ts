import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Type } from '@sinclair/typebox'
import { createCapabilityAdapterManifest } from '../../apps/server/src/modules/adapters/manifests.js'
import { registerCoreCapabilities } from '../../apps/server/src/modules/capability/core.js'
import { CapabilityRegistry } from '../../apps/server/src/modules/capability/registry.js'
import { EventBus } from '../../apps/server/src/modules/events/event-bus.js'
import { DirectCallRuntime } from '../../apps/server/src/modules/execution/direct-call-runtime.js'
import { StructuredLogRecorder } from '../../apps/server/src/modules/observability/structured-log.js'
import { openDatabase } from '../../apps/server/src/modules/store/database.js'
import { LensStore } from '../../apps/server/src/modules/store/store.js'

const paths: string[] = []
afterEach(async () => Promise.all(paths.splice(0).map((path) => rm(path, { recursive: true, force: true }))))

describe('Direct Call execution', () => {
  it('persists intent before execution and stores one normalized Result', async () => {
    const path = await mkdtemp(join(tmpdir(), 'lens-call-'))
    paths.push(path)
    const events = new EventBus({ configDigest: 'c', pairDigest: 'p', runtimeContractDigest: 'r' }, {
      heartbeatIntervalMs: 15000, maxBufferedEvents: 100, maxBufferedBytes: 65536
    })
    const logs = new StructuredLogRecorder()
    const store = new LensStore(openDatabase(resolve('.'), join(path, 'lens.db')), events, undefined, logs)
    const registry = new CapabilityRegistry()
    registerCoreCapabilities(registry, { store, workspaceRoot: path })
    const runtime = new DirectCallRuntime(store, registry, path, {
      instanceMax: 2, perAdapterMax: 2, perStepMax: 2
    }, undefined, undefined, undefined, logs)
    const call = await runtime.create({
      clientId: 'sha256:client',
      idempotencyKey: 'direct-1',
      capabilityId: 'system_echo',
      arguments: { text: 'hello', data: { value: 42 } }
    })
    expect(call.state).toBe('QUEUED')
    const completed = await waitFor(() => {
      const detail = store.callDetail(String(call.call_id))
      return detail.summary && (detail.summary as Readonly<Record<string, unknown>>).state === 'COMPLETED'
        ? detail
        : null
    })
    const result = store.resultDocument(String(completed.result_id))
    expect(result).toMatchObject({ outcome: 'success', text: 'hello', structured: { value: 42 } })
    expect(store.callsPage('user').items).toHaveLength(1)
    expect(logs.records()).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: 'call.execution.started', callId: call.call_id }),
      expect.objectContaining({ event: 'adapter.execution.started', capabilityId: 'system_echo' }),
      expect.objectContaining({ event: 'adapter.execution.completed', capabilityId: 'system_echo' }),
      expect.objectContaining({ event: 'call.terminal', callId: call.call_id, state: 'COMPLETED' })
    ]))
    expect(JSON.stringify(logs.records())).not.toContain('hello')

    const artifactDefinition = {
      id: 'artifact_test', version: '1', name: 'Artifact test', kind: 'function',
      shortDescription: 'Create an artifact.', searchHints: [], loadMode: 'eager',
      modelSurfaces: ['callable_schema'], inputSchema: Type.Object({}),
      adapterId: 'test.artifact', staticEffectScope: 'read_only',
      concurrencyAnalyzerId: 'core.read-only', defaultAssignment: 'none',
      timeoutMs: 1000, outputLimitBytes: 1000
    } as const
    registry.register(artifactDefinition, {
      execute() {
        return Promise.resolve({
          text: 'created',
          artifacts: [{ name: 'report.txt', mediaType: 'text/plain', bytes: Buffer.from('artifact body') }]
        })
      }
    }, createCapabilityAdapterManifest(artifactDefinition))
    const artifactCall = await runtime.create({
      clientId: 'sha256:client', idempotencyKey: 'direct-artifact',
      capabilityId: 'artifact_test', arguments: {}
    })
    const artifactCompleted = await waitFor(() => {
      const detail = store.callDetail(String(artifactCall.call_id))
      return detail.summary && (detail.summary as Readonly<Record<string, unknown>>).state === 'COMPLETED'
        ? detail
        : null
    })
    const artifactResult = store.resultDocument(String(artifactCompleted.result_id))
    const artifactId = String((artifactResult.artifact_ids as readonly string[])[0])
    const artifact = store.artifactFile(artifactId)
    expect(await readFile(artifact.path, 'utf8')).toBe('artifact body')
    expect(artifact).toMatchObject({ byteLength: 13, mediaType: 'text/plain' })
    store.close()
  })

  it('times out a generic Adapter but retains its execution lease until the Adapter settles', async () => {
    const path = await mkdtemp(join(tmpdir(), 'lens-call-timeout-'))
    paths.push(path)
    const events = new EventBus({ configDigest: 'c', pairDigest: 'p', runtimeContractDigest: 'r' }, {
      heartbeatIntervalMs: 15000, maxBufferedEvents: 100, maxBufferedBytes: 65536
    })
    const store = new LensStore(openDatabase(resolve('.'), join(path, 'lens.db')), events)
    const registry = new CapabilityRegistry()
    let release: (() => void) | undefined
    let executions = 0
    const timeoutDefinition = {
      id: 'timeout_test', version: '1', name: 'Timeout test', kind: 'function',
      shortDescription: 'Test generic Adapter timeout handling.', searchHints: [], loadMode: 'eager',
      modelSurfaces: ['callable_schema'], inputSchema: Type.Object({ hold: Type.Boolean() }),
      adapterId: 'test.timeout', staticEffectScope: 'full', concurrencyAnalyzerId: 'core.process',
      defaultAssignment: 'none', timeoutMs: 20, outputLimitBytes: 1000
    } as const
    registry.register(timeoutDefinition, {
      execute(input) {
        executions += 1
        if (input.arguments.hold !== true) return Promise.resolve({ text: 'next' })
        return new Promise((resolveExecution) => {
          release = () => resolveExecution({ text: 'late' })
        })
      }
    }, createCapabilityAdapterManifest(timeoutDefinition))
    const runtime = new DirectCallRuntime(store, registry, path, {
      instanceMax: 1, perAdapterMax: 1, perStepMax: 1
    })

    const first = await runtime.create({
      clientId: 'sha256:client', idempotencyKey: 'direct-timeout-1',
      capabilityId: 'timeout_test', arguments: { hold: true }
    })
    const timedOut = await waitFor(() => {
      const detail = store.callDetail(String(first.call_id))
      return (detail.summary as Readonly<Record<string, unknown>>).state === 'COMPLETED' ? detail : null
    })
    expect(timedOut.summary).toMatchObject({
      outcome: 'failed', error_code: 'CALL_TIMEOUT', outcome_unknown: true
    })
    expect(store.resultDocument(String(timedOut.result_id))).toMatchObject({
      outcome: 'failed', structured: { error_code: 'CALL_TIMEOUT' }
    })

    const second = await runtime.create({
      clientId: 'sha256:client', idempotencyKey: 'direct-timeout-2',
      capabilityId: 'timeout_test', arguments: { hold: false }
    })
    await new Promise((resolveWait) => setTimeout(resolveWait, 30))
    expect(store.callDetail(String(second.call_id)).summary).toMatchObject({ state: 'QUEUED' })
    expect(executions).toBe(1)

    if (release === undefined) throw new Error('The held Adapter execution did not start.')
    release()
    await waitFor(() => {
      const detail = store.callDetail(String(second.call_id))
      return (detail.summary as Readonly<Record<string, unknown>>).state === 'COMPLETED' ? detail : null
    })
    expect(executions).toBe(2)
    store.close()
  })
})

async function waitFor<T>(read: () => T | null): Promise<T> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const value = read()
    if (value !== null) return value
    await new Promise((resolveWait) => setTimeout(resolveWait, 5))
  }
  throw new Error('Timed out waiting for state transition.')
}
