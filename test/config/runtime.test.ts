import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ConfigRuntime } from '../../apps/server/src/modules/config/runtime.js'

const temporary: string[] = []
afterEach(async () => Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true }))))

describe('Config Runtime', () => {
  it('applies hot fields, preserves the last valid config, and defers restart-only fields', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lens-config-'))
    temporary.push(root)
    const path = join(root, 'lens.jsonc')
    const base = JSON.parse(await readFile(resolve('config/lens.jsonc'), 'utf8')) as Record<string, unknown>
    await writeFile(path, JSON.stringify(base), 'utf8')
    const runtime = new ConfigRuntime(path)
    await runtime.loadInitial()
    const originalPort = runtime.current.listen.port

    const hot = structuredClone(base)
    const hotConcurrency = hot.concurrency as Record<string, unknown>
    hotConcurrency.instanceMax = 3
    await writeFile(path, JSON.stringify(hot), 'utf8')
    await expect(runtime.reloadFromDisk()).resolves.toBe(true)
    expect(runtime.current.concurrency.instanceMax).toBe(3)
    expect(runtime.pendingRestart).toEqual([])

    const invalid = structuredClone(hot)
    const invalidSnapshot = invalid.snapshot as Record<string, unknown>
    invalidSnapshot.pageSizeDefault = 501
    invalidSnapshot.pageSizeMax = 500
    await writeFile(path, JSON.stringify(invalid), 'utf8')
    await expect(runtime.reloadFromDisk()).resolves.toBe(false)
    expect(runtime.current.concurrency.instanceMax).toBe(3)
    expect(runtime.document).toMatchObject({ file_valid: false })

    const restart = structuredClone(hot)
    const restartListen = restart.listen as Record<string, unknown>
    restartListen.port = originalPort + 1
    await writeFile(path, JSON.stringify(restart), 'utf8')
    await expect(runtime.reloadFromDisk()).resolves.toBe(true)
    expect(runtime.current.listen.port).toBe(originalPort)
    expect(runtime.pendingRestart).toContain('listen')
    expect(runtime.document).toMatchObject({ file_valid: true })
  })

  it('rejects page sizes above the Route contract maximum and oversized Model References', async () => {
    const content = JSON.parse(await readFile(resolve('config/lens.jsonc'), 'utf8')) as Record<string, unknown>
    const runtime = new ConfigRuntime('unused.jsonc')
    const snapshot = content.snapshot as Record<string, unknown>
    snapshot.pageSizeMax = 501
    const modelRoles = content.modelRoles as Record<string, unknown>
    modelRoles.default = `openai/${'m'.repeat(506)}`
    const result = runtime.validate(JSON.stringify(content))
    expect(result.valid).toBe(false)
    expect(result.errors.map((error) => error.code)).toEqual(expect.arrayContaining([
      'page_size_max', 'model_ref'
    ]))
  })
})
