import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Type } from '@sinclair/typebox'
import { registerCoreCapabilities } from '../../apps/server/src/modules/capability/core.js'
import { CapabilityRegistry } from '../../apps/server/src/modules/capability/registry.js'
import { EventBus } from '../../apps/server/src/modules/events/event-bus.js'
import { DirectCallRuntime } from '../../apps/server/src/modules/execution/direct-call-runtime.js'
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
    const store = new LensStore(openDatabase(resolve('.'), join(path, 'lens.db')), events)
    const registry = new CapabilityRegistry()
    registerCoreCapabilities(registry, { store, workspaceRoot: path })
    const runtime = new DirectCallRuntime(store, registry, path, {
      instanceMax: 2, perAdapterMax: 2, perStepMax: 2
    })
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

    registry.register({
      id: 'artifact_test', version: '1', name: 'Artifact test', kind: 'function',
      shortDescription: 'Create an artifact.', searchHints: [], loadMode: 'eager',
      modelSurfaces: ['callable_schema'], inputSchema: Type.Object({}),
      adapterId: 'test.artifact', staticEffectScope: 'read_only',
      concurrencyAnalyzerId: 'core.read-only', defaultAssignment: 'none',
      timeoutMs: 1000, outputLimitBytes: 1000
    }, {
      execute() {
        return Promise.resolve({
          text: 'created',
          artifacts: [{ name: 'report.txt', mediaType: 'text/plain', bytes: Buffer.from('artifact body') }]
        })
      }
    })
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
})

async function waitFor<T>(read: () => T | null): Promise<T> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const value = read()
    if (value !== null) return value
    await new Promise((resolveWait) => setTimeout(resolveWait, 5))
  }
  throw new Error('Timed out waiting for state transition.')
}
