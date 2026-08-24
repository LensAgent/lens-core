// Filesystem helpers for the Executor service. Ported from
// apps/server/src/modules/capability/core.ts (withinWorkspace, workspaceFiles,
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
import { dirname, relative, resolve, sep } from 'node:path'

export class ExecutorError extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
    this.name = 'ExecutorError'
  }
}

export async function withinWorkspace(root: string, path: string, allowMissing: boolean): Promise<string> {
  const absoluteRoot = await realpath(resolve(root))
  const target = resolve(absoluteRoot, path)
  if (!isWithin(absoluteRoot, target)) {
    throw new ExecutorError('CALL_ARGUMENTS_INVALID', 'The path is outside the workspace.')
  }
  let existing = target
  for (;;) {
    try {
      await lstat(existing)
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || !allowMissing) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          throw new ExecutorError('CALL_ARGUMENTS_INVALID', 'The path does not exist under the workspace.')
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
    throw new ExecutorError('CALL_ARGUMENTS_INVALID', 'The path resolves outside the workspace.')
  }
  return target
}

function isWithin(root: string, target: string): boolean {
  const relation = relative(root, target)
  return relation === '' || (relation !== '..' && !relation.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`))
}

export async function readWorkspaceFile(root: string, path: string): Promise<string> {
  const resolved = await withinWorkspace(root, path, false)
  return readFile(resolved, 'utf8')
}

export async function writeWorkspaceFile(
  root: string,
  path: string,
  content: string
): Promise<{ readonly relativePath: string; readonly bytes: number }> {
  const resolved = await withinWorkspace(root, path, true)
  await mkdir(dirname(resolved), { recursive: true })
  await writeFile(resolved, content, 'utf8')
  return { relativePath: relative(root, resolved), bytes: Buffer.byteLength(content) }
}

export async function editWorkspaceFile(
  root: string,
  path: string,
  oldString: string,
  newString: string,
  replaceAll: boolean
): Promise<{ readonly relativePath: string; readonly replacements: number; readonly bytes: number }> {
  const resolved = await withinWorkspace(root, path, false)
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
    relativePath: relative(root, resolved),
    replacements: replaceAll ? occurrences : 1,
    bytes: Buffer.byteLength(updated)
  }
}

export async function workspaceFiles(
  root: string,
  startPath: string,
  includeHidden: boolean,
  signal: AbortSignal
): Promise<readonly { readonly absolutePath: string; readonly relativePath: string }[]> {
  const start = await withinWorkspace(root, startPath, false)
  const startInfo = await lstat(start)
  const result: Array<{ readonly absolutePath: string; readonly relativePath: string }> = []
  const visit = async (absolutePath: string, relativePath: string): Promise<void> => {
    if (signal.aborted) throw new DOMException('The file operation was cancelled.', 'AbortError')
    const info = await lstat(absolutePath)
    if (info.isFile()) {
      result.push({ absolutePath, relativePath })
      return
    }
    if (!info.isDirectory()) return
    const entries = await readdir(absolutePath, { withFileTypes: true })
    for (const entry of entries) {
      if (!includeHidden && entry.name.startsWith('.')) continue
      if (entry.isSymbolicLink()) continue
      const childAbsolute = resolve(absolutePath, entry.name)
      const childRelative = relativePath === '' ? entry.name : `${relativePath}/${entry.name}`
      if (!isWithin(await realpath(resolve(root)), childAbsolute)) continue
      await visit(childAbsolute, childRelative.replaceAll(sep, '/'))
    }
  }
  const relativeStart = relative(root, start).replaceAll(sep, '/')
  if (!includeHidden && relativeStart.split('/').some((part) => part.startsWith('.'))) return []
  if (startInfo.isFile()) {
    return [{ absolutePath: start, relativePath: relativeStart }]
  }
  await visit(start, relativeStart)
  return result.sort((left, right) => compareCodePoint(left.relativePath, right.relativePath))
}

export async function browseWorkspace(
  root: string,
  path: string
): Promise<{ readonly relativePath: string; readonly entries: readonly { readonly name: string; readonly isDirectory: boolean }[] }> {
  const resolved = await withinWorkspace(root, path === '' ? '.' : path, false)
  const info = await lstat(resolved)
  if (!info.isDirectory()) {
    throw new ExecutorError('CALL_ARGUMENTS_INVALID', 'The path is not a directory.')
  }
  const entries = await readdir(resolved, { withFileTypes: true })
  const listed = entries
    .filter((entry) => !entry.name.startsWith('.'))
    .map((entry) => ({ name: entry.name, isDirectory: entry.isDirectory() }))
    .sort((left, right) => compareCodePoint(left.name, right.name))
  return { relativePath: relative(root, resolved).replaceAll(sep, '/'), entries: listed }
}

export function globMatcher(pattern: string): RegExp {
  const normalized = pattern.replaceAll('\\', '/')
  if (normalized.startsWith('/')) throw new ExecutorError('CALL_ARGUMENTS_INVALID', 'The glob pattern must be workspace-relative.')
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
  } catch (error) {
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
