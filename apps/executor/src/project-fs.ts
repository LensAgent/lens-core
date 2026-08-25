// Filesystem helpers for the Executor service. Ported from
// apps/server/src/modules/capability/core.ts (withinProject, projectFiles,
// globMatcher, createSearchRegExp, positiveLimit, compareCodePoint) so the
// Executor has no import-time dependency on the lens-core server module tree
// (it is meant to eventually run as an independent process/deployment).
//
// Behavior is intentionally identical to the original in-process adapters:
// same path-containment rules, same glob/grep matching semantics. If you
// change matching behavior here, keep it in sync with core.ts's copies (or
// finish the follow-up of extracting a single shared module) — this is a
// deliberate duplication, not a divergence.

import { lstat, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'

export class ExecutorError extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
    this.name = 'ExecutorError'
  }
}

export interface WorkspaceFile {
  readonly absolutePath: string
  readonly relativePath: string
  readonly searchPath: string
}

export async function withinWorkspace(
  workspacePaths: readonly string[],
  path: string,
  allowMissing: boolean
): Promise<string> {
  const roots = await workspaceRoots(workspacePaths)
  const absoluteRoot = selectWorkspaceRoot(roots, path)
  const target = resolve(absoluteRoot, path)
  if (!isWithin(absoluteRoot, target)) {
    throw new ExecutorError('CALL_ARGUMENTS_INVALID', 'The path is outside the Workspace.')
  }
  let existing = target
  for (;;) {
    try {
      await lstat(existing)
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || !allowMissing) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          throw new ExecutorError('CALL_ARGUMENTS_INVALID', 'The path does not exist under the Workspace.')
        }
        throw error
      }
      const parent = resolve(existing, '..')
      if (parent === existing) throw error
      existing = parent
    }
  }
  const resolvedExisting = await realpath(existing)
  if (!isWithin(absoluteRoot, resolvedExisting)) {
    throw new ExecutorError('CALL_ARGUMENTS_INVALID', 'The path resolves outside the Workspace.')
  }
  return target
}

function isWithin(root: string, target: string): boolean {
  const relation = relative(root, target)
  return relation === '' || (relation !== '..' && !relation.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`))
}

export async function readWorkspaceFile(workspacePaths: readonly string[], path: string): Promise<string> {
  const resolved = await withinWorkspace(workspacePaths, path, false)
  return readFile(resolved, 'utf8')
}

export async function writeProjectFile(
  workspacePaths: readonly string[],
  path: string,
  content: string
): Promise<{ readonly relativePath: string; readonly bytes: number }> {
  const resolved = await withinWorkspace(workspacePaths, path, true)
  await mkdir(dirname(resolved), { recursive: true })
  await writeFile(resolved, content, 'utf8')
  return { relativePath: resolved, bytes: Buffer.byteLength(content) }
}

export async function editProjectFile(
  workspacePaths: readonly string[],
  path: string,
  oldString: string,
  newString: string,
  replaceAll: boolean
): Promise<{ readonly relativePath: string; readonly replacements: number; readonly bytes: number }> {
  const resolved = await withinWorkspace(workspacePaths, path, false)
  const content = await readFile(resolved, 'utf8')
  const occurrences = content.split(oldString).length - 1
  if (occurrences === 0) {
    throw new ExecutorError('CALL_ARGUMENTS_INVALID', 'The old_string was not found in the file.')
  }
  if (occurrences > 1 && !replaceAll) {
    throw new ExecutorError('CALL_ARGUMENTS_INVALID', 'The old_string occurs more than once; set replace_all to edit all matches.')
  }
  const updated = replaceAll ? content.split(oldString).join(newString) : content.replace(oldString, newString)
  await writeFile(resolved, updated, 'utf8')
  return {
    relativePath: resolved,
    replacements: replaceAll ? occurrences : 1,
    bytes: Buffer.byteLength(updated)
  }
}

export async function workspaceFiles(
  workspacePaths: readonly string[],
  startPath: string,
  includeHidden: boolean,
  signal: AbortSignal
): Promise<readonly WorkspaceFile[]> {
  const roots = await workspaceRoots(workspacePaths)
  const selectedRoots = isAbsolute(startPath)
    ? roots.filter((root) => isWithin(root, resolve(startPath)))
    : roots
  const result: WorkspaceFile[] = []
  const visit = async (rootForVisit: string, absolutePath: string, relativePath: string): Promise<void> => {
    if (signal.aborted) throw new DOMException('The file operation was cancelled.', 'AbortError')
    const info = await lstat(absolutePath)
    if (info.isFile()) {
      result.push({ absolutePath, relativePath, searchPath: relativePath })
      return
    }
    if (!info.isDirectory()) return
    const entries = await readdir(absolutePath, { withFileTypes: true })
    for (const entry of entries) {
      if (!includeHidden && entry.name.startsWith('.')) continue
      if (entry.isSymbolicLink()) continue
      const childAbsolute = resolve(absolutePath, entry.name)
      const childRelative = relativePath === '' ? entry.name : `${relativePath}/${entry.name}`
      if (!isWithin(await realpath(resolve(rootForVisit)), childAbsolute)) continue
      await visit(rootForVisit, childAbsolute, childRelative.replaceAll(sep, '/'))
    }
  }
  for (const root of selectedRoots) {
    const start = await withinWorkspace([root], startPath, false)
    const startInfo = await lstat(start)
    const relativeStart = relative(root, start).replaceAll(sep, '/')
    if (!includeHidden && relativeStart.split('/').some((part) => part.startsWith('.'))) continue
    if (startInfo.isFile()) {
      result.push({ absolutePath: start, relativePath: relativeStart, searchPath: relativeStart })
      continue
    }
    await visit(root, start, relativeStart)
  }
  return result.sort((left, right) => compareCodePoint(left.absolutePath, right.absolutePath))
}

export async function browseWorkspace(
  workspacePaths: readonly string[],
  path: string
): Promise<{ readonly relativePath: string; readonly entries: readonly { readonly name: string; readonly isDirectory: boolean }[] }> {
  const resolved = await withinWorkspace(workspacePaths, path === '' ? '.' : path, false)
  const info = await lstat(resolved)
  if (!info.isDirectory()) {
    throw new ExecutorError('CALL_ARGUMENTS_INVALID', 'The path is not a directory.')
  }
  const entries = await readdir(resolved, { withFileTypes: true })
  const listed = entries
    .filter((entry) => !entry.name.startsWith('.'))
    .map((entry) => ({ name: entry.name, isDirectory: entry.isDirectory() }))
    .sort((left, right) => compareCodePoint(left.name, right.name))
  return { relativePath: resolved, entries: listed }
}

async function workspaceRoots(workspacePaths: readonly string[]): Promise<readonly string[]> {
  if (workspacePaths.length === 0) {
    throw new ExecutorError('CALL_ARGUMENTS_INVALID', 'The Workspace has no paths.')
  }
  return Promise.all(workspacePaths.map(async (path) => realpath(resolve(path))))
}

function selectWorkspaceRoot(roots: readonly string[], path: string): string {
  if (!isAbsolute(path)) {
    const primary = roots[0]
    if (primary === undefined) throw new ExecutorError('CALL_ARGUMENTS_INVALID', 'The Workspace has no primary path.')
    return primary
  }
  const target = resolve(path)
  const root = roots.find((candidate) => isWithin(candidate, target))
  if (root === undefined) throw new ExecutorError('CALL_ARGUMENTS_INVALID', 'The path is outside the Workspace.')
  return root
}

export function globMatcher(pattern: string): RegExp {
  const normalized = pattern.replaceAll('\\', '/')
  if (normalized.startsWith('/')) throw new ExecutorError('CALL_ARGUMENTS_INVALID', 'The glob pattern must be project-relative.')
  const hasSlash = normalized.includes('/')
  let source = '^'
  if (!hasSlash) source += '(?:.*/)?'
  for (let index = 0; index < normalized.length; index += 1) {
    const character = normalized[index]
    if (character === undefined) continue
    if (character === '*' && normalized[index + 1] === '*') {
      index += 1
      if (normalized[index + 1] === '/') {
        index += 1
        source += '(?:.*/)?'
      } else {
        source += '.*'
      }
    } else if (character === '*') {
      source += '[^/]*'
    } else if (character === '?') {
      source += '[^/]'
    } else {
      source += escapeRegExp(character)
    }
  }
  return new RegExp(`${source}$`, 'u')
}

export function createSearchRegExp(pattern: string, literal: boolean, caseInsensitive: boolean): RegExp {
  const source = literal ? escapeRegExp(pattern) : pattern
  try {
    return new RegExp(source, caseInsensitive ? 'iu' : 'u')
  } catch {
    throw new ExecutorError('CALL_ARGUMENTS_INVALID', 'The grep pattern is not a valid regular expression.')
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

export function positiveLimit(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : fallback
}

export function compareCodePoint(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}
