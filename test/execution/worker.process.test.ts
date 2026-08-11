import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runWorker } from '../../apps/server/src/modules/execution/worker.js'
import { StructuredLogRecorder } from '../../apps/server/src/modules/observability/structured-log.js'

const temporary: string[] = []

afterEach(async () => Promise.all(
  temporary.splice(0).map((path) => rm(path, { recursive: true, force: true }))
))

describe('Worker process lifecycle', () => {
  it('does not spawn when cancellation happened before dispatch', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lens-worker-pre-cancel-'))
    temporary.push(root)
    const marker = join(root, 'started.txt')
    const controller = new AbortController()
    controller.abort()

    await expect(runWorker({
      callId: 'call:pre-cancel',
      command: process.execPath,
      args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'started')`],
      cwd: root,
      env: stringEnvironment(),
      timeoutMs: 5000,
      outputLimitBytes: 4096
    }, controller.signal)).rejects.toMatchObject({ code: 'WORKER_CANCELLED' })
    await expect(access(marker)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('reports timeout and terminates the spawned process tree', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lens-worker-tree-'))
    temporary.push(root)
    const parentScript = join(root, 'parent.mjs')
    const childScript = join(root, 'child.mjs')
    const marker = join(root, 'descendant-survived.txt')
    const parentPid = join(root, 'parent.pid')
    await writeFile(parentScript, [
      "import { spawn } from 'node:child_process'",
      "import { writeFileSync } from 'node:fs'",
      "const child = spawn(process.execPath, [process.env.LENS_CHILD_SCRIPT], { stdio: 'ignore' })",
      "child.once('spawn', () => writeFileSync(process.env.LENS_PARENT_PID, String(process.pid)))",
      'setInterval(() => {}, 1000)'
    ].join('\n'))
    await writeFile(childScript, [
      "import { writeFile } from 'node:fs/promises'",
      "setTimeout(() => { void writeFile(process.env.LENS_MARKER, 'alive') }, 2000)",
      'setInterval(() => {}, 1000)'
    ].join('\n'))

    await expect(runWorker({
      callId: 'call:timeout-tree',
      command: process.execPath,
      args: [parentScript],
      cwd: root,
      env: {
        ...stringEnvironment(),
        LENS_CHILD_SCRIPT: childScript,
        LENS_MARKER: marker,
        LENS_PARENT_PID: parentPid
      },
      timeoutMs: 500,
      outputLimitBytes: 4096
    }, new AbortController().signal)).rejects.toMatchObject({ code: 'WORKER_TIMEOUT' })

    expect(processIsAlive(Number(await readFile(parentPid, 'utf8')))).toBe(false)
    await new Promise((resolveWait) => setTimeout(resolveWait, 2200))
    await expect(access(marker)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('reports cancellation independently of the child exit status', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lens-worker-cancel-'))
    temporary.push(root)
    const script = join(root, 'wait.mjs')
    const workerPid = join(root, 'worker.pid')
    await writeFile(script, [
      "import { writeFileSync } from 'node:fs'",
      "writeFileSync(process.env.LENS_WORKER_PID, String(process.pid))",
      "process.on('SIGTERM', () => process.exit(0))",
      'setInterval(() => {}, 1000)'
    ].join('\n'))
    const controller = new AbortController()
    const running = runWorker({
      callId: 'call:cancel',
      command: process.execPath,
      args: [script],
      cwd: root,
      env: { ...stringEnvironment(), LENS_WORKER_PID: workerPid },
      timeoutMs: 5000,
      outputLimitBytes: 4096
    }, controller.signal)
    setTimeout(() => controller.abort(), 100)

    await expect(running).rejects.toMatchObject({ code: 'WORKER_CANCELLED' })
    expect(processIsAlive(Number(await readFile(workerPid, 'utf8')))).toBe(false)
  })

  it('bounds combined stdout and stderr without changing process success', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lens-worker-output-'))
    temporary.push(root)
    const logs = new StructuredLogRecorder()
    const response = await runWorker({
      callId: 'call:output-limit',
      command: process.execPath,
      args: ['-e', "process.stdout.write('a'.repeat(64)); process.stderr.write('b'.repeat(64))"],
      cwd: root,
      env: { ...stringEnvironment(), LENS_TEST_SECRET: 'must-not-be-logged' },
      timeoutMs: 5000,
      outputLimitBytes: 80
    }, new AbortController().signal, logs)

    expect(response.exitCode).toBe(0)
    expect(Buffer.byteLength(response.stdout) + Buffer.byteLength(response.stderr)).toBe(80)
    expect(response.truncated).toBe(true)
    expect(logs.records()).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: 'worker.execution.started', callId: 'call:output-limit' }),
      expect.objectContaining({
        event: 'worker.execution.completed', callId: 'call:output-limit', outcome: 'success', outputBytes: 80
      })
    ]))
    expect(JSON.stringify(logs.records())).not.toContain('must-not-be-logged')
  })
})

function stringEnvironment(): Readonly<Record<string, string>> {
  return Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)
  )
}

function processIsAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new TypeError('The Worker PID is invalid.')
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
