import { spawn } from 'node:child_process'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { relative, resolve, sep } from 'node:path'
import { fail, type Call, type Json, type Workspace } from './domain.js'
import type { Store } from './store.js'

export class CallRunner {
  readonly #running = new Set<string>()

  constructor(readonly store: Store) {}

  run(projectId: string, callId: string): void {
    if (this.#running.has(callId)) return
    this.#running.add(callId)
    void this.#execute(projectId, callId).finally(() => this.#running.delete(callId))
  }

  async #execute(projectId: string, callId: string): Promise<void> {
    let call: Call
    try {
      call = this.store.transitionCall(projectId, callId, 'queued', 'running')
    } catch {
      return
    }
    try {
      const workspace = this.store.getWorkspace(projectId, call.workspaceId)
      const output = await execute(call.capability, call.input, workspace)
      this.store.transitionCall(projectId, callId, 'running', 'completed', output)
    } catch (error) {
      this.store.transitionCall(projectId, callId, 'running', 'failed', null, error instanceof Error ? error.message : 'The capability failed.')
    }
  }
}

export function capabilities(): readonly string[] {
  return ['echo', 'read_file', 'write_file', 'list_files', 'run_command']
}

async function execute(capability: string, input: Json, workspace: Workspace): Promise<Json> {
  const value = record(input)
  if (capability === 'echo') return value
  if (capability === 'read_file') return { content: await readFile(pathInWorkspace(workspace, requireText(value.path, 'path')), 'utf8') }
  if (capability === 'write_file') {
    await writeFile(pathInWorkspace(workspace, requireText(value.path, 'path')), requireText(value.content, 'content'), 'utf8')
    return { written: true }
  }
  if (capability === 'list_files') {
    return { entries: await readdir(pathInWorkspace(workspace, typeof value.path === 'string' ? value.path : '.')) }
  }
  if (capability === 'run_command') {
    const command = requireText(value.command, 'command')
    const args = Array.isArray(value.args) ? value.args.map((entry) => requireText(jsonPart(entry), 'args')) : []
    return run(command, args, workspace.paths[0])
  }
  fail('CAPABILITY_NOT_FOUND', 404, 'The Capability does not exist.')
}

function pathInWorkspace(workspace: Workspace, path: string): string {
  const root = workspace.paths[0]
  if (root === undefined) fail('WORKSPACE_INVALID', 503, 'The Workspace has no root path.')
  const absolute = resolve(root, path)
  const relation = relative(root, absolute)
  if (relation === '..' || relation.startsWith(`..${sep}`) || relation === '') fail('WORKSPACE_PATH_INVALID', 400, 'The path escapes the Workspace.')
  return absolute
}

function run(command: string, args: readonly string[], cwd: string | undefined): Promise<Json> {
  if (cwd === undefined) fail('WORKSPACE_INVALID', 503, 'The Workspace has no root path.')
  return new Promise((resolveResult, reject) => {
    const process = spawn(command, args, { cwd, shell: false, windowsHide: true })
    let stdout = ''
    let stderr = ''
    process.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk })
    process.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk })
    process.once('error', reject)
    process.once('close', (code) => resolveResult({ code: code ?? -1, stdout, stderr }))
  })
}

function record(value: Json): Readonly<Record<string, Json>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail('INVALID_INPUT', 400, 'Call input must be an object.')
  return value as Readonly<Record<string, Json>>
}

function jsonPart(value: unknown): Json | undefined {
  if (value === undefined || value === null || typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') return value
  if (Array.isArray(value)) return value as readonly Json[]
  if (typeof value === 'object') return value as Readonly<Record<string, Json>>
  fail('INVALID_INPUT', 400, 'Call input contains a non-JSON value.')
}

function requireText(value: Json | undefined, field: string): string {
  if (typeof value !== 'string' || value.length === 0) fail('INVALID_INPUT', 400, `${field} must be a non-empty string.`)
  return value
}
