import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CapabilityRegistry } from '../../apps/server/src/modules/capability/registry.js'
import { PluginRuntime } from '../../apps/server/src/modules/plugins/runtime.js'

const temporary: string[] = []
const cleanups: Array<() => void> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

describe('Plugin Runtime', () => {
  it('collects AccessPort replacement declarations and exposes deviations', async () => {
    const root = await pluginRoot('lens-plugin-deviations')
    await writePlugin(root, 'plugin-a', {
      activate: `context.replaceAccessPort({
        identifyClient: async () => ({ clientId: 'plugin:client', clientKind: 'browser' }),
        authorizeRequest: async () => {}
      }, {
        compatible: false,
        mode: 'plugin_allowlist',
        deviations: ['The plugin allows cross-origin browser access.']
      })`
    })
    const runtime = new PluginRuntime(root)
    await runtime.discover()
    await runtime.activate(new CapabilityRegistry())

    expect(runtime.snapshots).toHaveLength(1)
    expect(runtime.snapshots[0]).toMatchObject({
      plugin_id: 'plugin-a',
      version: '1.0.0',
      status: 'incompatible',
      replaced_ports: ['access'],
      compatibility_deviations: ['The plugin allows cross-origin browser access.'],
      error_code: null
    })
    expect(runtime.accessPort()).toBeDefined()
    expect(runtime.accessContract()).toEqual({
      provider: 'plugin',
      plugin_id: 'plugin-a',
      mode: 'plugin_allowlist',
      compatibility_deviations: ['The plugin allows cross-origin browser access.']
    })
    expect(await runtime.accessPort()?.identifyClient({})).toEqual({
      clientId: 'plugin:client',
      clientKind: 'browser'
    })
  })

  it('keeps a compatible AccessPort replacement loaded without deviations', async () => {
    const root = await pluginRoot('lens-plugin-compatible')
    await writePlugin(root, 'plugin-b', {
      activate: `context.replaceAccessPort({
        identifyClient: async () => ({ clientId: 'plugin:client', clientKind: 'native' }),
        authorizeRequest: async () => {}
      }, { compatible: true, mode: 'device_allowlist' })`
    })
    const runtime = new PluginRuntime(root)
    await runtime.discover()
    await runtime.activate(new CapabilityRegistry())

    expect(runtime.snapshots[0]).toMatchObject({
      status: 'loaded',
      replaced_ports: ['access'],
      compatibility_deviations: []
    })
    expect(runtime.accessContract()).toEqual({
      provider: 'plugin',
      plugin_id: 'plugin-b',
      mode: 'device_allowlist',
      compatibility_deviations: []
    })
  })

  it('rejects a second AccessPort replacement', async () => {
    const root = await pluginRoot('lens-plugin-two-access')
    await writePlugin(root, 'plugin-c', {
      activate: `context.replaceAccessPort({
        identifyClient: async () => ({ clientId: 'plugin:client', clientKind: 'native' }),
        authorizeRequest: async () => {}
      }, { compatible: true, mode: 'device_allowlist' })`
    })
    await writePlugin(root, 'plugin-d', {
      activate: `context.replaceAccessPort({
        identifyClient: async () => ({ clientId: 'plugin:client-2', clientKind: 'native' }),
        authorizeRequest: async () => {}
      }, { compatible: true, mode: 'device_allowlist' })`
    })
    const runtime = new PluginRuntime(root)
    await runtime.discover()
    await expect(runtime.activate(new CapabilityRegistry()))
      .rejects.toMatchObject({ code: 'PLUGIN_LOAD_FAILED' })
  })

  it('rejects incompatible declarations without deviations', async () => {
    const root = await pluginRoot('lens-plugin-no-deviations')
    await writePlugin(root, 'plugin-e', {
      activate: `context.replaceAccessPort({
        identifyClient: async () => ({ clientId: 'plugin:client', clientKind: 'native' }),
        authorizeRequest: async () => {}
      }, { compatible: false, mode: 'custom' })`
    })
    const runtime = new PluginRuntime(root)
    await runtime.discover()
    await expect(runtime.activate(new CapabilityRegistry()))
      .rejects.toMatchObject({ code: 'PLUGIN_LOAD_FAILED' })
  })

  it('rejects a manifest without a Node.js engine declaration', async () => {
    const root = await pluginRoot('lens-plugin-bad-engine')
    const directory = join(root, 'plugin-f')
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'lens-plugin.json'), JSON.stringify({
      id: 'plugin-f',
      version: '1.0.0',
      engines: { bun: '>=1.0' },
      entry: 'index.mjs'
    }, null, 2), 'utf8')
    const runtime = new PluginRuntime(root)
    await expect(runtime.discover()).rejects.toMatchObject({ code: 'PLUGIN_LOAD_FAILED' })
  })

  it('marks snapshots pending_restart when plugin code changes', async () => {
    const root = await pluginRoot('lens-plugin-pending-restart')
    await writePlugin(root, 'plugin-g', { activate: '' })
    const runtime = new PluginRuntime(root)
    await runtime.discover()
    await runtime.activate(new CapabilityRegistry())
    const snapshots = runtime.snapshots
    expect(snapshots[0]).toMatchObject({ plugin_id: 'plugin-g', status: 'loaded' })

    let changed = 0
    cleanups.push(runtime.startWatching(() => { changed += 1 }, (error) => { throw error }))
    await writeFile(join(root, 'plugin-g', 'index.mjs'), 'export const plugin = { activate() {} }\n', 'utf8')

    await waitFor(() => (changed > 0 ? changed : null))
    expect(runtime.snapshots).toBe(snapshots)
    expect(snapshots[0]).toMatchObject({
      plugin_id: 'plugin-g',
      version: '1.0.0',
      status: 'pending_restart',
      replaced_ports: [],
      compatibility_deviations: [],
      error_code: null
    })
  })

  it('marks snapshots pending_restart when a plugin directory appears', async () => {
    const root = await pluginRoot('lens-plugin-pending-restart-dir')
    await writePlugin(root, 'plugin-g', { activate: '' })
    const runtime = new PluginRuntime(root)
    await runtime.discover()
    await runtime.activate(new CapabilityRegistry())

    let changed = 0
    cleanups.push(runtime.startWatching(() => { changed += 1 }, (error) => { throw error }))
    await writePlugin(root, 'plugin-h', { activate: '' })

    await waitFor(() => (changed > 0 ? changed : null))
    expect(runtime.snapshots.map((snapshot) => snapshot.status)).toEqual(['pending_restart'])
  })
})

async function pluginRoot(prefix: string): Promise<string> {
  // Windows libuv crashes on `fs.watch` under the OS temp directory, so watcher
  // tests use a workspace-local root. `afterEach` always removes it.
  const path = await mkdtemp(join(process.cwd(), `${prefix}-`))
  temporary.push(path)
  return path
}

async function writePlugin(root: string, id: string, body: {
  readonly activate: string
}): Promise<void> {
  const directory = join(root, id)
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'lens-plugin.json'), JSON.stringify({
    id,
    version: '1.0.0',
    engines: { node: '>=20' },
    entry: 'index.mjs'
  }, null, 2), 'utf8')
  await writeFile(join(directory, 'index.mjs'), `
export const plugin = {
  async activate(context) {
    ${body.activate}
  }
}
`, 'utf8')
}

async function waitFor<T>(read: () => T | null | Promise<T | null>): Promise<T> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const value = await read()
    if (value !== null) return value
    await new Promise((resolveWait) => setTimeout(resolveWait, 5))
  }
  throw new Error('Timed out waiting for the plugin watcher.')
}
