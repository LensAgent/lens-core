// Runs `git <args>` inside the project (or a subdirectory of it), and a
// generic terminal command runner. Both spawn a real subprocess directly
// (no worker-runner subprocess indirection like lens-core's in-process
// TerminalCommandRunAdapter uses) — the Executor process itself is already
// the isolation boundary once it runs as a separate service/machine.

import { spawn } from 'node:child_process'
import { withinWorkspace } from './project-fs.js'

export interface CommandResult {
  readonly exitCode: number
  readonly signal: string | null
  readonly stdout: string
  readonly stderr: string
  readonly durationMs: number
  readonly stdoutTruncated: boolean
  readonly stderrTruncated: boolean
}

async function runProcess(
  command: string,
  args: readonly string[],
  cwd: string,
  env: Readonly<Record<string, string>>,
  timeoutMs: number,
  outputLimitBytes: number,
  signal: AbortSignal
): Promise<CommandResult> {
  const startedAt = Date.now()
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let stdout = Buffer.alloc(0)
    let stderr = Buffer.alloc(0)
    let stdoutTruncated = false
    let stderrTruncated = false
    let settled = false

    const timer = setTimeout(() => {
      if (settled) return
      child.kill('SIGKILL')
    }, timeoutMs)

    const onAbort = (): void => {
      if (settled) return
      child.kill('SIGKILL')
    }
    signal.addEventListener('abort', onAbort, { once: true })

    child.stdout.on('data', (chunk: Buffer) => {
      if (stdout.byteLength >= outputLimitBytes) {
        stdoutTruncated = true
        return
      }
      stdout = Buffer.concat([stdout, chunk]).subarray(0, outputLimitBytes)
    })
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.byteLength >= outputLimitBytes) {
        stderrTruncated = true
        return
      }
      stderr = Buffer.concat([stderr, chunk]).subarray(0, outputLimitBytes)
    })
    child.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      reject(error)
    })
    child.on('close', (code, killSignal) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      resolvePromise({
        exitCode: code ?? -1,
        signal: killSignal,
        stdout: stdout.toString('utf8'),
        stderr: stderr.toString('utf8'),
        durationMs: Date.now() - startedAt,
        stdoutTruncated,
        stderrTruncated
      })
    })
  })
}

export async function runCommand(input: {
  readonly workspacePaths: readonly string[]
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
  readonly timeoutMs: number
  readonly outputLimitBytes: number
  readonly signal: AbortSignal
}): Promise<CommandResult> {
  const cwd = await withinWorkspace(input.workspacePaths, input.cwd === '' ? '.' : input.cwd, false)
  return runProcess(input.command, input.args, cwd, input.env, input.timeoutMs, input.outputLimitBytes, input.signal)
}

const ALLOWED_GIT_SUBCOMMANDS = new Set([
  'status', 'diff', 'log', 'show', 'branch', 'add', 'commit', 'checkout',
  'switch', 'restore', 'stash', 'remote', 'fetch', 'pull', 'push', 'tag',
  'reset', 'rev-parse', 'ls-files', 'blame', 'init', 'clone', 'config'
])

export async function runGit(input: {
  readonly workspacePaths: readonly string[]
  readonly args: readonly string[]
  readonly cwd: string
  readonly timeoutMs: number
  readonly signal: AbortSignal
}): Promise<CommandResult> {
  const subcommand = input.args[0]
  if (subcommand === undefined || !ALLOWED_GIT_SUBCOMMANDS.has(subcommand)) {
    throw new Error(`git subcommand '${String(subcommand)}' is not allowed.`)
  }
  const cwd = await withinWorkspace(input.workspacePaths, input.cwd === '' ? '.' : input.cwd, false)
  return runProcess('git', input.args, cwd, {}, input.timeoutMs, 1048576, input.signal)
}
