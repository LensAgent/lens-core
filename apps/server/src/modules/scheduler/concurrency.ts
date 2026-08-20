import { relative, resolve, sep } from 'node:path'
import type {
  ConcurrencyAnalysis,
  ResourceClaim
} from '../../../../../packages/contracts/src/index.js'

export function failClosedConcurrency(reason: string): ConcurrencyAnalysis {
  return {
    safe: false,
    claims: [{ key: 'global:unclassified', access: 'exclusive' }],
    reason
  }
}

export function claimsConflict(left: ResourceClaim, right: ResourceClaim): boolean {
  if (!resourceOverlap(left.key, right.key)) return false
  return left.access === 'exclusive'
    || right.access === 'exclusive'
    || left.access === 'write'
    || right.access === 'write'
}

export function analysesConflict(
  left: ConcurrencyAnalysis,
  right: ConcurrencyAnalysis
): boolean {
  return left.claims.some((a) => right.claims.some((b) => claimsConflict(a, b)))
}

export function fileClaim(
  workspaceRoot: string,
  path: string,
  access: 'read' | 'write'
): ConcurrencyAnalysis {
  const root = resolve(workspaceRoot)
  const target = resolve(root, path)
  const relation = relative(root, target)
  if (relation === '..' || relation.startsWith(`..${sep}`)) {
    return failClosedConcurrency('workspace path escapes the configured root')
  }
  const normalized = process.platform === 'win32' ? target.toLowerCase() : target
  return {
    safe: true,
    claims: [{ key: `workspace:file:${normalized}`, access }],
    reason: 'canonical workspace file target'
  }
}

function resourceOverlap(left: string, right: string): boolean {
  if (left === right) return true
  if (left === 'workspace:filesystem' && right.startsWith('workspace:')) return true
  if (right === 'workspace:filesystem' && left.startsWith('workspace:')) return true
  const leftFile = parsePathKey(left)
  const rightFile = parsePathKey(right)
  if (leftFile === null || rightFile === null) return false
  return leftFile === rightFile
    || leftFile.startsWith(`${rightFile}${sep}`)
    || rightFile.startsWith(`${leftFile}${sep}`)
}

function parsePathKey(key: string): string | null {
  const prefix = key.startsWith('workspace:file:')
    ? 'workspace:file:'
    : key.startsWith('workspace:dir:')
      ? 'workspace:dir:'
      : null
  return prefix === null ? null : key.slice(prefix.length)
}

export function partitionAnalyses(
  analyses: readonly ConcurrencyAnalysis[]
): readonly { readonly kind: 'parallel' | 'serial'; readonly indexes: readonly number[] }[] {
  const partitions: Array<{ kind: 'parallel' | 'serial'; indexes: number[] }> = []
  let open: { kind: 'parallel'; indexes: number[] } | undefined
  analyses.forEach((analysis, index) => {
    const compatible = analysis.safe && open !== undefined
      && open.indexes.every((other) => !analysesConflict(analyses[other] ?? failClosedConcurrency('missing'), analysis))
    if (compatible && open !== undefined) {
      open.indexes.push(index)
      return
    }
    if (!analysis.safe) {
      open = undefined
      partitions.push({ kind: 'serial', indexes: [index] })
      return
    }
    open = { kind: 'parallel', indexes: [index] }
    partitions.push(open)
  })
  return partitions
}
