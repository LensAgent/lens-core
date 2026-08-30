import { launch, type LensRuntime } from '../launch.js'

export async function run(runtime: 'node' | 'bun'): Promise<void> {
  const server = await launch({ runtime })
  process.stdout.write(`lens-core listening at ${server.url}\n`)
  listenForShutdown(server)
}

function listenForShutdown(server: LensRuntime): void {
  let closing = false
  const close = (): void => {
    if (closing) return
    closing = true
    void server.close().finally(() => process.exit(0))
  }
  process.once('SIGINT', close)
  process.once('SIGTERM', close)
}
