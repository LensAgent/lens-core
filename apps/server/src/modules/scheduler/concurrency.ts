import { isAbsolute, relative, resolve, sep } from 'node:path'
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
  workspacePaths: readonly string[],
  path: string,
  access: 'read' | 'write'
): ConcurrencyAnalysis {
  const roots = workspacePaths.map((path) => resolve(path))
  const root = isAbsolute(path)
    ? roots.find((candidate) => isWithin(candidate, path))
    : roots[0]
  if (root === undefined) {
    return failClosedConcurrency('project path escapes the configured root')
  }
  const target = resolve(root, path)
  if (!isWithin(root, target)) return failClosedConcurrency('project path escapes the configured root')
  const normalized = process.platform === 'win32' ? target.toLowerCase() : target
  return {
    safe: true,
    claims: [{ key: `project:file:${normalized}`, access }],
    reason: 'canonical project file target'
  }
}

function isWithin(root: string, target: string): boolean {
  const relation = relative(root, target)
  return relation === '' || (relation !== '..' && !relation.startsWith(`..${sep}`))
}

function resourceOverlap(left: string, right: string): boolean {
  if (left === right) return true
  if (left === 'project:filesystem' && right.startsWith('project:')) return true
  if (right === 'project:filesystem' && left.startsWith('project:')) return true
  const leftFile = parsePathKey(left)
  const rightFile = parsePathKey(right)
  if (leftFile === null || rightFile === null) return false
  return leftFile === rightFile
    || leftFile.startsWith(`${rightFile}${sep}`)
    || rightFile.startsWith(`${leftFile}${sep}`)
}

function parsePathKey(key: string): string | null {
  const prefix = key.startsWith('project:file:')
    ? 'project:file:'
    : key.startsWith('project:dir:')
      ? 'project:dir:'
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
