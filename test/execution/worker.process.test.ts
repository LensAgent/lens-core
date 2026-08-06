import { access, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runWorker } from '../../apps/server/src/modules/execution/worker.js'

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
    await writeFile(parentScript, [
      "import { spawn } from 'node:child_process'",
      "spawn(process.execPath, [process.env.LENS_CHILD_SCRIPT], { stdio: 'ignore' })",
      'setInterval(() => {}, 1000)'
    ].join('\n'))
    await writeFile(childScript, [
      "import { writeFile } from 'node:fs/promises'",
      "setTimeout(() => { void writeFile(process.env.LENS_MARKER, 'alive') }, 500)",
      'setInterval(() => {}, 1000)'
    ].join('\n'))

    await expect(runWorker({
      callId: 'call:timeout-tree',
      command: process.execPath,
      args: [parentScript],
      cwd: root,
      env: { ...stringEnvironment(), LENS_CHILD_SCRIPT: childScript, LENS_MARKER: marker },
      timeoutMs: 100,
      outputLimitBytes: 4096
    }, new AbortController().signal)).rejects.toMatchObject({ code: 'WORKER_TIMEOUT' })

    await new Promise((resolveWait) => setTimeout(resolveWait, 650))
    await expect(access(marker)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('reports cancellation independently of the child exit status', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lens-worker-cancel-'))
    temporary.push(root)
    const script = join(root, 'wait.mjs')
    await writeFile(script, [
      "process.on('SIGTERM', () => process.exit(0))",
      'setInterval(() => {}, 1000)'
    ].join('\n'))
    const controller = new AbortController()
    const running = runWorker({
      callId: 'call:cancel',
      command: process.execPath,
      args: [script],
      cwd: root,
      env: stringEnvironment(),
      timeoutMs: 5000,
      outputLimitBytes: 4096
    }, controller.signal)
    setTimeout(() => controller.abort(), 100)

    await expect(running).rejects.toMatchObject({ code: 'WORKER_CANCELLED' })
  })

  it('bounds combined stdout and stderr without changing process success', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lens-worker-output-'))
    temporary.push(root)
    const response = await runWorker({
      callId: 'call:output-limit',
      command: process.execPath,
      args: ['-e', "process.stdout.write('a'.repeat(64)); process.stderr.write('b'.repeat(64))"],
      cwd: root,
      env: stringEnvironment(),
      timeoutMs: 5000,
      outputLimitBytes: 80
    }, new AbortController().signal)

    expect(response.exitCode).toBe(0)
    expect(Buffer.byteLength(response.stdout) + Buffer.byteLength(response.stderr)).toBe(80)
    expect(response.truncated).toBe(true)
  })
})

function stringEnvironment(): Readonly<Record<string, string>> {
  return Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)
  )
}
