import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { acquireRuntimeLock } from '../src/core/runtime-lock.ts'

test('the runtime lease survives path aliases and is released after process termination', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lens-runtime-lock-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const release = acquireRuntimeLock(root, 'database.sqlite')
  assert.throws(() => acquireRuntimeLock(root, './nested/../database.sqlite'), { code: 'CORE_ALREADY_RUNNING' })
  release()
  const source = `import { acquireRuntimeLock } from ${JSON.stringify(new globalThis.URL('../src/core/runtime-lock.ts', import.meta.url).href)};
    process.on('exit', acquireRuntimeLock(process.argv[1], 'database.sqlite')); process.stdout.write('locked'); setInterval(() => {}, 1000);`
  const child = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), '--input-type=module', '-e', source, root], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  const exited = once(child, 'exit')
  try {
    await Promise.race([once(child.stdout, 'data'), exited.then(() => { throw new Error('The child exited before acquiring the lock.') })])
    assert.throws(() => acquireRuntimeLock(root, 'database.sqlite'), { code: 'CORE_ALREADY_RUNNING' })
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill()
    await exited
  }
  acquireRuntimeLock(root, 'database.sqlite')()
})
