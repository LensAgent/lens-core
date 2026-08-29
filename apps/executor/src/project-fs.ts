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

import { lstat, mkdir, open, readFile, readdir, realpath, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { runInNewContext } from 'node:vm'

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
  allowMissing: boolean,
  fullAccess = false
): Promise<string> {
  const roots = await workspaceRoots(workspacePaths)
  const primaryRoot = roots[0]
  if (primaryRoot === undefined) {
    throw new ExecutorError('CALL_ARGUMENTS_INVALID', 'The Workspace has no primary path.')
  }
  if (fullAccess) {
    const target = isAbsolute(path) ? resolve(path) : resolve(primaryRoot, path)
    if (!allowMissing) await lstat(target)
    return target
  }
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

export async function readWorkspaceFile(
  workspacePaths: readonly string[],
  path: string,
  maxBytes = 1048576,
  signal?: AbortSignal,
  fullAccess = false
): Promise<{ readonly content: string; readonly truncated: boolean }> {
  const resolved = await withinWorkspace(workspacePaths, path, false, fullAccess)
  return readFilePrefix(resolved, maxBytes, signal)
}

export async function writeProjectFile(
  workspacePaths: readonly string[],
  path: string,
  content: string,
  signal?: AbortSignal,
  fullAccess = false
): Promise<{ readonly relativePath: string; readonly bytes: number }> {
  throwIfAborted(signal)
  const resolved = await withinWorkspace(workspacePaths, path, true, fullAccess)
  throwIfAborted(signal)
  await mkdir(dirname(resolved), { recursive: true })
  const finalPath = await withinWorkspace(workspacePaths, path, true, fullAccess)
  throwIfAborted(signal)
  await writeFile(finalPath, content, 'utf8')
  return { relativePath: finalPath, bytes: Buffer.byteLength(content) }
}

export async function editProjectFile(
  workspacePaths: readonly string[],
  path: string,
  oldString: string,
  newString: string,
  replaceAll: boolean,
  signal?: AbortSignal,
  fullAccess = false
): Promise<{ readonly relativePath: string; readonly replacements: number; readonly bytes: number }> {
  throwIfAborted(signal)
  const resolved = await withinWorkspace(workspacePaths, path, false, fullAccess)
  const content = await readFile(resolved, 'utf8')
  throwIfAborted(signal)
  const occurrences = content.split(oldString).length - 1
  if (occurrences === 0) {
    throw new ExecutorError('CALL_ARGUMENTS_INVALID', 'The old_string was not found in the file.')
  }
  if (occurrences > 1 && !replaceAll) {
    throw new ExecutorError('CALL_ARGUMENTS_INVALID', 'The old_string occurs more than once; set replace_all to edit all matches.')
  }
  const updated = replaceAll ? content.split(oldString).join(newString) : content.replace(oldString, newString)
  const finalPath = await withinWorkspace(workspacePaths, path, false, fullAccess)
  const current = await readFile(finalPath, 'utf8')
  if (current !== content) {
    throw new ExecutorError('CALL_STATE_CONFLICT', 'The file changed while it was being edited.')
  }
  throwIfAborted(signal)
  await writeFile(finalPath, updated, 'utf8')
  return {
    relativePath: finalPath,
    replacements: replaceAll ? occurrences : 1,
    bytes: Buffer.byteLength(updated)
  }
}

export async function* workspaceFiles(
  workspacePaths: readonly string[],
  startPath: string,
  includeHidden: boolean,
  signal: AbortSignal,
  fullAccess = false
): AsyncGenerator<WorkspaceFile> {
  const roots = await workspaceRoots(workspacePaths)
  const selectedRoots = fullAccess && isAbsolute(startPath)
    ? [resolve(startPath)]
    : isAbsolute(startPath)
    ? roots.filter((root) => isWithin(root, resolve(startPath)))
    : roots
  if (selectedRoots.length === 0) {
    throw new ExecutorError('CALL_ARGUMENTS_INVALID', 'The path is outside the Workspace.')
  }
  const visit = async function* (
    rootForVisit: string,
    absolutePath: string,
    relativePath: string
  ): AsyncGenerator<WorkspaceFile> {
    throwIfAborted(signal)
    const info = await lstat(absolutePath)
    if (info.isFile()) {
      const resolvedFile = await realpath(absolutePath)
      if (!fullAccess && !isWithin(await realpath(rootForVisit), resolvedFile)) return
      yield { absolutePath: resolvedFile, relativePath, searchPath: relativePath }
      return
    }
    if (!info.isDirectory()) return
    const entries = (await readdir(absolutePath, { withFileTypes: true }))
      .sort((left, right) => compareCodePoint(left.name, right.name))
    for (const entry of entries) {
      throwIfAborted(signal)
      if (!includeHidden && entry.name.startsWith('.')) continue
      if (entry.isSymbolicLink()) continue
      const childAbsolute = resolve(absolutePath, entry.name)
      const childRelative = relativePath === '' ? entry.name : `${relativePath}/${entry.name}`
      let resolvedChild: string
      try {
        resolvedChild = await realpath(childAbsolute)
      } catch {
        continue
      }
      if (!fullAccess && !isWithin(await realpath(rootForVisit), resolvedChild)) continue
      yield* visit(rootForVisit, resolvedChild, childRelative.replaceAll(sep, '/'))
    }
  }
  for (const root of selectedRoots) {
    const start = await withinWorkspace([root], startPath, false, fullAccess)
    const startInfo = await lstat(start)
    const relativeStart = relative(root, start).replaceAll(sep, '/')
    if (!includeHidden && relativeStart.split('/').some((part) => part.startsWith('.'))) continue
    if (startInfo.isFile()) {
      yield { absolutePath: start, relativePath: relativeStart, searchPath: relativeStart }
      continue
    }
    yield* visit(root, start, relativeStart)
  }
}

export async function browseWorkspace(
  workspacePaths: readonly string[],
  path: string,
  fullAccess = false
): Promise<{ readonly relativePath: string; readonly entries: readonly { readonly name: string; readonly isDirectory: boolean }[] }> {
  const resolved = await withinWorkspace(workspacePaths, path === '' ? '.' : path, false, fullAccess)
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
  if (Buffer.byteLength(pattern, 'utf8') > 4096) {
    throw new ExecutorError('CALL_ARGUMENTS_INVALID', 'The grep pattern is too large.')
  }
  const source = literal ? escapeRegExp(pattern) : pattern
  if (!literal && hasNestedQuantifier(source)) {
    throw new ExecutorError('CALL_ARGUMENTS_INVALID', 'The grep pattern is too complex.')
  }
  try {
    return new RegExp(source, caseInsensitive ? 'iu' : 'u')
  } catch {
    throw new ExecutorError('CALL_ARGUMENTS_INVALID', 'The grep pattern is not a valid regular expression.')
  }
}

export function testSearchRegExp(pattern: RegExp, line: string, signal: AbortSignal, literal: boolean): boolean {
  throwIfAborted(signal)
  pattern.lastIndex = 0
  if (literal) return pattern.test(line)
  try {
    return Boolean(runInNewContext('pattern.test(value)', { pattern, value: line }, { timeout: 25 }))
  } catch (error) {
    if (error instanceof Error && /Script execution timed out/u.test(error.message)) {
      throw new ExecutorError('CALL_TIMEOUT', 'The grep pattern exceeded its execution time limit.')
    }
    throw error
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

function hasNestedQuantifier(source: string): boolean {
  if (/\\[1-9]/u.test(source)) return true
  const groups: Array<{ hasQuantifier: boolean }> = []
  let escaped = false
  let inClass = false
  let previousWasGroup = false
  let previousGroupHadQuantifier = false
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index]
    if (character === undefined) continue
    if (escaped) {
      escaped = false
      continue
    }
    if (character === '\\') {
      escaped = true
      continue
    }
    if (character === '[') {
      inClass = true
      previousWasGroup = false
      continue
    }
    if (character === ']' && inClass) {
      inClass = false
      continue
    }
    if (inClass) continue
    if (character === '(') {
      groups.push({ hasQuantifier: false })
      previousWasGroup = false
      continue
    }
    if (character === ')' && groups.length > 0) {
      const group = groups.pop()
      previousWasGroup = true
      previousGroupHadQuantifier = group?.hasQuantifier === true
      continue
    }
    if (character !== '*' && character !== '+' && character !== '?' && character !== '{') {
      previousWasGroup = false
      continue
    }
    if (previousWasGroup && previousGroupHadQuantifier) return true
    const current = groups[groups.length - 1]
    if (current !== undefined) current.hasQuantifier = true
    previousWasGroup = false
  }
  return false
}

async function readFilePrefix(
  path: string,
  maxBytes: number,
  signal?: AbortSignal
): Promise<{ readonly content: string; readonly truncated: boolean }> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || maxBytes > 64 * 1024 * 1024) {
    throw new ExecutorError('CALL_ARGUMENTS_INVALID', 'The file read limit is invalid.')
  }
  const handle = await open(path, 'r')
  try {
    const buffer = Buffer.alloc(maxBytes + 1)
    let offset = 0
    while (offset < buffer.byteLength) {
      throwIfAborted(signal)
      const result = await handle.read(buffer, offset, buffer.byteLength - offset, null)
      if (result.bytesRead === 0) break
      offset += result.bytesRead
    }
    return {
      content: buffer.subarray(0, Math.min(offset, maxBytes)).toString('utf8'),
      truncated: offset > maxBytes
    }
  } finally {
    await handle.close()
  }
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw new DOMException('The file operation was cancelled.', 'AbortError')
}

export function positiveLimit(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : fallback
}

export function compareCodePoint(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}
