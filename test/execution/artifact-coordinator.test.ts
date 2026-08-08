import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ArtifactCoordinator } from '../../apps/server/src/modules/execution/artifact-coordinator.js'

const temporary: string[] = []

afterEach(async () => {
  await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

describe('ArtifactCoordinator', () => {
  it('skips pending paths during purge and deletes them after unregister', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lens-artifacts-'))
    temporary.push(root)
    const coordinator = new ArtifactCoordinator()
    const inFlight = resolve(root, 'in-flight.bin')
    const stable = resolve(root, 'stable.bin')
    await writeFile(inFlight, 'pending body')
    await writeFile(stable, 'stable body')
    await coordinator.register(inFlight)
    const deleted = await coordinator.purgeFiles(root, [inFlight, stable])
    expect(deleted).toEqual([stable])
    await expect(readFile(inFlight, 'utf8')).resolves.toBe('pending body')
    await expect(readFile(stable, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    await coordinator.unregister(inFlight)
    const cleaned = await coordinator.purgeFiles(root, [inFlight])
    expect(cleaned).toEqual([resolve(root, 'in-flight.bin')])
    await expect(readFile(inFlight, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('never deletes files outside the artifact root', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lens-artifacts-'))
    const outside = await mkdtemp(join(tmpdir(), 'lens-outside-'))
    temporary.push(root, outside)
    const target = resolve(outside, 'foreign.bin')
    await writeFile(target, 'keep me')
    const coordinator = new ArtifactCoordinator()
    const deleted = await coordinator.purgeFiles(root, [target])
    expect(deleted).toEqual([])
    await expect(readFile(target, 'utf8')).resolves.toBe('keep me')
  })

  it('serializes pending registration against the purge scan', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lens-artifacts-'))
    temporary.push(root)
    const coordinator = new ArtifactCoordinator()
    await mkdir(root, { recursive: true })
    const writes = await Promise.all([
      coordinator.register(resolve(root, 'a.bin')),
      coordinator.purgeFiles(root, [resolve(root, 'a.bin')]),
      coordinator.register(resolve(root, 'b.bin'))
    ])
    expect(coordinator.pendingPaths()).toEqual(
      expect.arrayContaining([resolve(root, 'a.bin'), resolve(root, 'b.bin')])
    )
    expect(writes[1]).toEqual([])
  })
})
