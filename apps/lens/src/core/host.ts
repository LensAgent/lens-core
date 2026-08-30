import { resolve } from 'node:path'
import { AccessControl } from './access.js'
import { loadConfig } from './config.js'
import { openDatabase } from './database.js'
import { EventBus } from './events.js'
import { CallRunner } from './execution.js'
import { createServer } from './server.js'
import { Store } from './store.js'

export interface LaunchOptions {
  readonly installRoot?: string
  readonly configPath?: string
  readonly runtime?: 'node' | 'bun'
}

export interface LensRuntime {
  readonly url: string
  close(): Promise<void>
}

export async function launchCore(options: LaunchOptions = {}): Promise<LensRuntime> {
  const root = resolve(options.installRoot ?? process.cwd())
  const config = await loadConfig(root, options.configPath ?? 'config/lens.jsonc')
  const access = new AccessControl(root, config.pairPath)
  await access.load()
  const events = new EventBus()
  const store = new Store(openDatabase(root, config.database.path), events)
  if (store.listProjects(true).length === 0) store.createProject({ name: 'Project', paths: [root] })
  const calls = new CallRunner(store)
  const server = createServer({ config, access, store, events, calls })
  await server.listen({ host: config.listen.host, port: config.listen.port })
  let closing: Promise<void> | undefined
  return {
    url: `http://${config.listen.host}:${config.listen.port}`,
    close: () => {
      if (closing !== undefined) return closing
      closing = (async () => {
        const serverClosing = server.close()
        server.server.closeAllConnections()
        await serverClosing
        events.close()
        store.close()
      })()
      return closing
    }
  }
}
