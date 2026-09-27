import { launch, type LensRuntime } from '../launch.js'

export async function run(runtime: 'node' | 'bun'): Promise<void> {
  ignoreStdoutErrors()
  const server = await launch({ runtime })
  announce(`lens-core listening at ${server.url}\n`)
  listenForShutdown(server)
}

function listenForShutdown(server: LensRuntime): void {
  let closing = false
  const close = (): void => {
    if (closing) return
    closing = true
    void server.close().then(() => process.exit(0), () => process.exit(1))
  }
  // The graceful stop a process manager is expected to use: a request on the Server's control
  // path, not a signal. The signal handlers stay for an interactive terminal and for anything that
  // does send one, but they are not the documented Stop mechanism.
  void server.shutdownRequested.then(close)
  process.once('SIGINT', close)
  process.once('SIGTERM', close)
}

/**
 * A detached Core keeps running after the program that started it exits, and it must not depend on
 * that program's stdio pipes. When the read end of an inherited stdout pipe closes, the next write
 * raises EPIPE — asynchronously, as a stream `error` event, so `try`/`catch` around the write does
 * not see it and the default handling ends the process. Swallowing it here keeps a healthy runtime
 * alive; stdout is a startup courtesy, not a runtime dependency. Diagnostics go to the
 * Observability log sink, which is unaffected.
 */
function ignoreStdoutErrors(): void {
  process.stdout.on('error', () => undefined)
}

function announce(line: string): void {
  // Also guarded synchronously: an already-closed or non-writable stdout throws from `write`
  // itself rather than emitting.
  try {
    process.stdout.write(line)
  } catch {
    // Nothing to report to, and nothing about the runtime is wrong.
  }
}
