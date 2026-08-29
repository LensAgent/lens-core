import { spawn, type ChildProcess } from 'node:child_process'
import { restrictedProcessEnvironment } from '../../server/src/modules/execution/process-environment.js'

export async function terminateProcessTree(
  child: ChildProcess,
  processClosed: Promise<void>
): Promise<boolean> {
  if (child.pid === undefined) {
    await processClosed
    return true
  }
  if (process.platform === 'win32') {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await killWindowsTree(child)
      if (await waitForProcessClose(processClosed, 75)) return true
    }
    child.kill()
    await processClosed
    return true
  }
  try {
    process.kill(-child.pid, 'SIGTERM')
  } catch {
    child.kill('SIGTERM')
  }
  await new Promise((resolveWait) => setTimeout(resolveWait, 250))
  try {
    process.kill(-child.pid, 'SIGKILL')
  } catch {
    // The process group already exited.
  }
  await processClosed
  return true
}

async function killWindowsTree(child: ChildProcess): Promise<void> {
  await new Promise<void>((resolveTermination) => {
    if (child.pid === undefined) {
      resolveTermination()
      return
    }
    const killer = spawn('taskkill.exe', ['/pid', String(child.pid), '/T', '/F'], {
      env: restrictedProcessEnvironment(),
      windowsHide: true,
      shell: false,
      stdio: 'ignore'
    })
    killer.once('error', () => {
      child.kill()
      resolveTermination()
    })
    killer.once('close', () => resolveTermination())
  })
}

async function waitForProcessClose(processClosed: Promise<void>, timeoutMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      processClosed.then(() => true),
      new Promise<boolean>((resolveTimeout) => {
        timer = setTimeout(() => resolveTimeout(false), timeoutMs)
      })
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}
