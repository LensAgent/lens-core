import { launch } from '../launch.js'

const runtime = await launch({ runtime: 'node' })
process.stdout.write(`lens-core listening at ${runtime.url}\n`)

let closing = false
const close = (): void => {
  if (closing) return
  closing = true
  void runtime.close().finally(() => process.exit(0))
}

process.once('SIGINT', close)
process.once('SIGTERM', close)
