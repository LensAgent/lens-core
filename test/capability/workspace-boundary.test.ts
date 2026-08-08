import { access, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AdapterInput } from '../../packages/contracts/src/index.js'
import { registerCoreCapabilities } from '../../apps/server/src/modules/capability/core.js'
import { CapabilityRegistry } from '../../apps/server/src/modules/capability/registry.js'
import { EventBus } from '../../apps/server/src/modules/events/event-bus.js'
import { openDatabase } from '../../apps/server/src/modules/store/database.js'
import { LensStore } from '../../apps/server/src/modules/store/store.js'

const temporary: string[] = []

afterEach(async () => Promise.all(
  temporary.splice(0).map((path) => rm(path, { recursive: true, force: true }))
))

describe('Workspace capability boundary', () => {
  it('rejects reads and writes through a symlink or junction that leaves the workspace', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lens-workspace-'))
    const outside = await mkdtemp(join(tmpdir(), 'lens-outside-'))
    temporary.push(root, outside)
    await writeFile(join(outside, 'secret.txt'), 'outside')
    await symlink(outside, join(root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir')

    const events = new EventBus({ configDigest: 'c', pairDigest: 'p', runtimeContractDigest: 'r' }, {
      heartbeatIntervalMs: 15000, maxBufferedEvents: 100, maxBufferedBytes: 65536
    })
    const store = new LensStore(openDatabase(resolve('.'), join(root, 'lens.db')), events)
    const registry = new CapabilityRegistry()
    registerCoreCapabilities(registry, { store, workspaceRoot: root })
    const signal = new AbortController().signal
    try {
      const readCapability = registry.resolve('workspace_file_read')
      await expect(readCapability.adapter.execute(adapterInput(
        readCapability.definition,
        root,
        { path: 'escape/secret.txt' }
      ), signal)).rejects.toMatchObject({ code: 'CALL_ARGUMENTS_INVALID' })

      const writeCapability = registry.resolve('workspace_file_write')
      await expect(writeCapability.adapter.execute(adapterInput(
        writeCapability.definition,
        root,
        { path: 'escape/created.txt', content: 'escaped' }
      ), signal)).rejects.toMatchObject({ code: 'CALL_ARGUMENTS_INVALID' })
      await expect(access(join(outside, 'created.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      store.close()
    }
  })
})

function adapterInput(
  capability: AdapterInput['capability'],
  workspaceRoot: string,
  argumentsValue: Readonly<Record<string, unknown>>
): AdapterInput {
  return {
    callId: 'call:boundary',
    capability,
    arguments: argumentsValue,
    agentId: null,
    workspaceRoot
  }
}
