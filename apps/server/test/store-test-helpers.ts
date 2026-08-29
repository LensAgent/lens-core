import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventBus } from '../src/modules/events/event-bus.js'
import { openDatabase } from '../src/modules/store/database.js'
import { LensStore, type DefinitionSnapshot } from '../src/modules/store/store.js'

export const definition: DefinitionSnapshot = {
  definition: {
    id: 'test.echo',
    version: '1',
    name: 'Test Echo',
    kind: 'function',
    shortDescription: 'Test capability',
    searchHints: ['test'],
    loadMode: 'eager',
    modelSurfaces: ['callable_schema'],
    adapterId: 'test.echo',
    staticEffectScope: 'read_only',
    concurrencyAnalyzerId: 'core.read-only',
    timeoutMs: 1000,
    outputLimitBytes: 1024
  },
  definitionJson: '{}',
  definitionDigest: 'definition:test.echo:1',
  catalogEntry: {
    capability_id: 'test.echo',
    kind: 'function',
    name: 'Test Echo',
    short_description: 'Test capability',
    search_hints: ['test'],
    load_mode: 'eager',
    model_surfaces: ['callable_schema'],
    definition_version: '1',
    definition_digest: 'definition:test.echo:1'
  }
}

export function createTestStore(installRoot: string): {
  readonly directory: string
  readonly databasePath: string
  readonly store: LensStore
  cleanup(): void
} {
  const directory = mkdtempSync(join(tmpdir(), 'lens-core-test-'))
  const databasePath = join(directory, 'lens.db')
  const store = new LensStore(openDatabase(installRoot, databasePath), createEventBus())
  return {
    directory,
    databasePath,
    store,
    cleanup: () => {
      store.close()
      rmSync(directory, { recursive: true, force: true })
    }
  }
}

export function createEventBus(): EventBus {
  return new EventBus({
    configDigest: 'config:test',
    pairDigest: 'pair:test',
    runtimeContractDigest: 'runtime:test'
  }, {
    heartbeatIntervalMs: 60_000,
    maxBufferedEvents: 100,
    maxBufferedBytes: 1024 * 1024
  })
}

export async function createTaskAndSession(
  store: LensStore,
  input: { readonly initialPrompt?: string; readonly initialMessage?: string } = {}
): Promise<Readonly<Record<string, unknown>>> {
  const task = await store.createTask('Test Task', 'project:default')
  return store.createSession({
    taskId: String(task.task_id),
    name: 'Test Session',
    defaults: {
      model: 'test/model',
      modelReasoningEffort: 'medium',
      policyPreset: 'default'
    },
    definitions: [],
    ...(input.initialPrompt === undefined ? {} : { initialPrompt: input.initialPrompt }),
    ...(input.initialMessage === undefined ? {} : { initialMessage: input.initialMessage })
  })
}
