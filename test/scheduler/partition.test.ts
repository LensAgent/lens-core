import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import type { ConcurrencyAnalysis } from '../../packages/contracts/src/index.js'
import { partitionAnalyses } from '../../apps/server/src/modules/scheduler/concurrency.js'

describe('ordered partitions', () => {
  it('never places conflicting writes in the same parallel partition', () => {
    fc.assert(fc.property(
      fc.array(fc.record({ key: fc.integer({ min: 0, max: 5 }), write: fc.boolean() }), { minLength: 1, maxLength: 50 }),
      (items) => {
        const analyses: ConcurrencyAnalysis[] = items.map((item) => ({
          safe: true,
          claims: [{ key: `file:${item.key}`, access: item.write ? 'write' : 'read' }],
          reason: 'property test'
        }))
        for (const partition of partitionAnalyses(analyses)) {
          if (partition.kind !== 'parallel') continue
          for (let left = 0; left < partition.indexes.length; left += 1) {
            for (let right = left + 1; right < partition.indexes.length; right += 1) {
              const a = items[partition.indexes[left] ?? -1]
              const b = items[partition.indexes[right] ?? -1]
              expect(a === undefined || b === undefined || a.key !== b.key || (!a.write && !b.write)).toBe(true)
            }
          }
        }
      }
    ))
  })

  it('uses serial barriers for fail-closed analysis', () => {
    expect(partitionAnalyses([
      { safe: false, claims: [{ key: 'global:unclassified', access: 'exclusive' }], reason: 'unknown' }
    ])).toEqual([{ kind: 'serial', indexes: [0] }])
  })
})
