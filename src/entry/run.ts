import { parseArgs } from 'node:util'
import { LensError } from '../core/domain.js'
import type { LensRuntime } from '../launch.js'

const help = `Usage:
  lens-core [--config <file>]
  lens-core init [--config <file>]
  lens-core --help

Start Core using the current directory as its installation root.
--config selects a file relative to that root, or an absolute file.
The default is config/lens.jsonc.

init creates a configuration from the bundled template without replacing an
existing file. Configure your Provider and model before starting a conversation.
Initialization does not test connections or start any components.
`

export async function run(runtime: 'node', args: readonly string[] = process.argv.slice(2)): Promise<void> {
  ignoreStdoutErrors()
  try {
    const { values, positionals } = parseArgs({
      args: args[0] === '--' ? args.slice(1) : [...args],
      allowPositionals: true,
      options: { config: { type: 'string' }, help: { type: 'boolean', short: 'h' } }
    })
    const command = positionals[0]
    if (positionals.length > 1 || command !== undefined && command !== 'init') {
      throw new Error('Unknown command or extra argument. Run "lens-core --help" for usage.')
    }
    if (values.config !== undefined && values.config.trim().length === 0) {
      throw new Error('--config requires a non-empty file path.')
    }
    if (values.help === true) {
      announce(help)
      return
    }
    if (command === 'init') {
      const { initializeConfig } = await import('./init.js')
      const result = await initializeConfig(process.cwd(), values.config)
      announce(`${result.status}: ${result.path}\n`)
      announce(result.status === 'created'
        ? 'Configuration initialized. Review the Provider and model settings; connections have not been tested.\n'
        : 'Existing configuration preserved. Its contents have not been validated or changed.\n')
      return
    }
    const { launch } = await import('../launch.js')
    const server = await launch({ runtime, ...(values.config === undefined ? {} : { configPath: values.config }) })
    announce(`lens-core listening at ${server.url}\n`)
    listenForShutdown(server)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`${error instanceof LensError ? `${error.code}: ` : ''}${message}\n`)
    if (error instanceof LensError) {
      if (Array.isArray(error.details.issues)) process.stderr.write(`${JSON.stringify(error.details.issues)}\n`)
      if (error.code === 'CONFIG_INVALID' && typeof error.details.reason === 'string') process.stderr.write(`${error.details.reason}\n`)
    }
    process.exitCode = 1
  }
}

function listenForShutdown(server: LensRuntime): void {
  let closing = false
  const close = (): void => {
    if (closing) return
    closing = true
    void server.close().then(() => process.exit(0), (error: unknown) => {
      process.stderr.write(`Shutdown error: ${error instanceof Error ? error.message : String(error)}\n`)
      process.exit(1)
    })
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
let stdoutErrorsIgnored = false
function ignoreStdoutErrors(): void {
  if (stdoutErrorsIgnored) return
  stdoutErrorsIgnored = true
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
