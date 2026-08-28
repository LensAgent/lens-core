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

// Launches the Executor host OS's own native file manager pointed at an
// already-validated absolute directory. Deliberately narrow (no arbitrary
// command/args, unlike runCommand) — a human "reveal this folder" convenience,
// not a general subprocess capability. Resolves as soon as the OS reports the
// launcher process actually spawned, not when it exits: `explorer.exe` on
// Windows is known to sometimes exit non-zero even after successfully opening
// a window (especially when handing off to an already-running Explorer), so
// waiting on 'close'/'exit' here would misreport real successes as failures.
export async function openInFileManager(target: string): Promise<{ readonly platform: string }> {
  const { command, args } = nativeFileManagerLaunch(target)
  await new Promise<void>((resolvePromise, reject) => {
    const child = spawn(command, args, { stdio: 'ignore', detached: true })
    child.once('error', reject)
    child.once('spawn', () => {
      child.unref()
      resolvePromise()
    })
  })
  return { platform: process.platform }
}

function nativeFileManagerLaunch(target: string): { readonly command: string; readonly args: readonly string[] } {
  if (process.platform === 'darwin') return { command: 'open', args: [target] }
  if (process.platform === 'win32') return { command: 'explorer', args: [target] }
  return { command: 'xdg-open', args: [target] }
}

// Shows the host OS's own native "choose a folder" dialog and blocks until
// the user picks or cancels. Unlike openInFileManager (fire-and-forget), this
// genuinely needs the launcher's exit/stdout, so it goes through runProcess
// with a long (default ~10 minute) timeout as a safety net — the caller
// treats a timeout the same as an explicit cancel (see server.ts), not an
// error, since it just means nobody was there to answer the dialog.
export async function chooseWorkspaceFolder(
  defaultLocation: string,
  timeoutMs = 600000
): Promise<{ readonly cancelled: boolean; readonly path: string | null }> {
  const { command, args } = nativeFolderPickerCommand(defaultLocation)
  const controller = new AbortController()
  const result = await runProcess(command, args, defaultLocation, {}, timeoutMs, 65536, controller.signal)
  if (result.signal !== null || result.exitCode !== 0) {
    // Covers Cancel (zenity exits 1; our own timeout-kill) uniformly as
    // "nothing was chosen" rather than surfacing a scary error for what is,
    // from the user's point of view, just closing a dialog.
    return { cancelled: true, path: null }
  }
  const stdout = result.stdout.trim()
  if (stdout.length === 0 || stdout === 'CANCELLED') return { cancelled: true, path: null }
  return { cancelled: false, path: stdout.replace(/[/\\]+$/u, '') }
}

function nativeFolderPickerCommand(defaultLocation: string): { readonly command: string; readonly args: readonly string[] } {
  if (process.platform === 'darwin') {
    const escaped = defaultLocation.replaceAll('\\', '\\\\').replaceAll('"', '\\"')
    const script = [
      'try',
      `  set chosenFolder to choose folder with prompt "Select Workspace Directory" default location (POSIX file "${escaped}")`,
      '  return POSIX path of chosenFolder',
      'on error errText number errNum',
      '  if errNum is -128 then',
      '    return "CANCELLED"',
      '  else',
      '    error errText number errNum',
      '  end if',
      'end try'
    ].join('\n')
    return { command: 'osascript', args: ['-e', script] }
  }
  if (process.platform === 'win32') {
    const escaped = defaultLocation.replaceAll("'", "''")
    const script = [
      "Add-Type -AssemblyName System.Windows.Forms;",
      "$dialog = New-Object System.Windows.Forms.FolderBrowserDialog;",
      "$dialog.Description = 'Select Workspace Directory';",
      `$dialog.SelectedPath = '${escaped}';`,
      'if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $dialog.SelectedPath } else { Write-Output "CANCELLED" }'
    ].join(' ')
    return { command: 'powershell', args: ['-NoProfile', '-NonInteractive', '-Command', script] }
  }
  const normalized = defaultLocation.endsWith('/') ? defaultLocation : `${defaultLocation}/`
  return { command: 'zenity', args: ['--file-selection', '--directory', '--title=Select Workspace Directory', `--filename=${normalized}`] }
}
