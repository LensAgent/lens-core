import { createHash } from 'node:crypto'
import { type BigIntStats, closeSync, constants as fsConstants, lstatSync, openSync, readSync, readdirSync, realpathSync } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { parse } from 'yaml'
import type { CapabilityAdapter, CapabilityOutput } from '../core/domain.js'
import type { RegisteredCapability } from './capabilities.js'
import { capabilityManifest } from './manifests.js'
import { skillInput } from './tool-inputs.js'
import { skillOutput } from './tool-outputs.js'
import { structuredOutput } from './tool-schema.js'

const roots = ['skills', '.agents/skills', '.codex/skills'] as const
const MAX_SKILL_BYTES = 262144
const MAX_FRONTMATTER_CHARS = 16384
const MAX_NAME_CHARS = 128
const MAX_TITLE_CHARS = 256
const MAX_DESCRIPTION_CHARS = 2048
const OPEN_FLAGS = process.platform === 'win32'
  ? fsConstants.O_RDONLY
  : fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW

export interface SkillSource { readonly workspace_index: number; readonly path: string }
export interface SkillIssue {
  readonly code: 'invalid_skill' | 'skill_conflict'
  readonly source: SkillSource
  readonly retained?: boolean
  readonly reason?: 'unreadable' | 'invalid_metadata'
  readonly capability_id?: string
  readonly selected_source?: SkillSource
}
export interface SkillScan {
  readonly capabilities: readonly RegisteredCapability[]
  readonly snapshots: ReadonlyMap<string, RegisteredCapability>
  readonly sources: Readonly<Record<string, SkillSource>>
  readonly issues: readonly SkillIssue[]
  readonly unchanged: () => Promise<boolean>
}

export function workspaceSkills(workspacePaths: readonly string[]): readonly RegisteredCapability[] {
  return scanWorkspaceSkills(workspacePaths).capabilities
}

export function scanWorkspaceSkills(workspacePaths: readonly string[], previous: ReadonlyMap<string, RegisteredCapability> = new Map(),
  options: { readonly extraRoots?: readonly string[]; readonly exclude?: readonly string[] } = {}): SkillScan {
  const signatures = new Map<string, string | undefined>()
  const observe = (path: string) => {
    const info = lstatSync(path, { bigint: true, throwIfNoEntry: false })
    signatures.set(path, info && signature(info))
    return info
  }
  const selected = new Map<string, RegisteredCapability>()
  const snapshots = new Map<string, RegisteredCapability>()
  const sources: Record<string, SkillSource> = {}
  const issues: SkillIssue[] = []
  for (const [index, workspacePath] of workspacePaths.entries()) {
    const resolvedWorkspace = resolve(workspacePath)
    observe(resolvedWorkspace)
    const workspace = realpathSync(resolvedWorkspace)
    const exclusions = (options.exclude ?? []).flatMap(entry => {
      const path = resolve(workspace, entry)
      observe(path)
      try {
        const canonical = realpathSync(path)
        observe(canonical)
        return inside(workspace, canonical) ? [path, canonical] : [path]
      } catch (error) { if (missing(error)) return [path]; return [path] }
    })
    const excluded = (path: string): boolean => exclusions.some(entry => inside(entry, path))
    for (const rootName of new Set([...roots, ...(options.extraRoots ?? [])])) {
      const root = resolve(workspace, rootName)
      if (!inside(workspace, root) || excluded(root) || !observe(root)?.isDirectory()) continue
      let canonicalRoot: string
      let dirEntries
      try {
        canonicalRoot = realpathSync(root)
        if (!inside(workspace, canonicalRoot) || excluded(canonicalRoot)) continue
        dirEntries = readdirSync(root, { withFileTypes: true }).filter((item) => item.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))
      } catch {
        continue
      }
      for (const entry of dirEntries) {
        const source = resolve(root, entry.name, 'SKILL.md')
        if (excluded(source)) continue
        let sourceInfo: SkillSource = { workspace_index: index + 1, path: relative(workspace, source).replaceAll(sep, '/') }
        let capability: RegisteredCapability | undefined
        try {
          const info = observe(source)
          if (!info?.isFile()) continue
          if (info.size > BigInt(MAX_SKILL_BYTES)) throw new Error('Skill instructions exceed 256 KiB.')
          const canonical = realpathSync(source)
          if (!inside(workspace, canonical) || excluded(canonical)) continue
          sourceInfo = { workspace_index: index + 1, path: relative(workspace, canonical).replaceAll(sep, '/') }
          const fd = openSync(canonical, OPEN_FLAGS)
          let content: string
          try {
            const bytes = Buffer.allocUnsafe(Number(info.size) + 1)
            let offset = 0
            while (offset < bytes.length) {
              const read = readSync(fd, bytes, offset, bytes.length - offset, null)
              if (read === 0) break
              offset += read
            }
            if (offset !== Number(info.size)) throw new Error('Skill instructions changed while reading.')
            content = bytes.toString('utf8', 0, offset).trim()
          } finally { closeSync(fd) }
          const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(content)
          if (/^---\r?\n/u.test(content) && frontmatter === null) throw new Error('Skill frontmatter is incomplete.')
          if (frontmatter !== null && (frontmatter[1]?.length ?? 0) > MAX_FRONTMATTER_CHARS) {
            throw new Error('Skill frontmatter exceeds 16 KiB.')
          }
          const metadata: unknown = frontmatter === null ? {} : parse(frontmatter[1] ?? '')
          if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) throw new Error('Skill metadata must be an object.')
          const values = metadata as Readonly<Record<string, unknown>>
          if (values.name !== undefined && (typeof values.name !== 'string' || values.name.length > MAX_NAME_CHARS || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(values.name))) {
            throw new Error('Skill name is invalid.')
          }
          if (values.description !== undefined && (typeof values.description !== 'string' || values.description.length > MAX_DESCRIPTION_CHARS)) {
            throw new Error('Skill description must be a bounded string.')
          }
          const name = typeof values.name === 'string'
            ? values.name
            : entry.name.replace(/[^A-Za-z0-9._-]/g, '-').replace(/^-+|-+$/g, '').slice(0, MAX_NAME_CHARS)
          if (name.length === 0) continue
          const id = `skill:${name}`
          const title = (/^#\s+(.+)$/m.exec(content)?.[1]?.trim() ?? name).slice(0, MAX_TITLE_CHARS)
          const skillDir = dirname(canonical)
          const promptText = [
            `Skill: ${title}`,
            `Source: ${relative(workspace, canonical).replaceAll(sep, '/')}`,
            `Base directory: ${skillDir}`,
            `Content-Digest: ${createHash('sha256').update(content).digest('hex')}`,
            '',
            content
          ].join('\n')
          const adapter: CapabilityAdapter = {
            id: `skill.${name}`,
            execute: () => Promise.resolve<CapabilityOutput>(structuredOutput({ instructions: promptText, base_directory: skillDir, ...skillFiles(workspace, skillDir) }))
          }
          const definition = {
            id,
            title,
            description: typeof values.description === 'string' ? values.description : `Load the ${title} instructions from this Workspace.`,
            inputSchema: skillInput,
            outputSchema: skillOutput,
            effect: 'read_only' as const,
            adapterId: adapter.id,
            loadMode: 'deferred' as const,
            outputLimitBytes: MAX_SKILL_BYTES,
            defaultAssignment: 'all_new_agents' as const,
            kind: 'skill' as const,
            promptText
          }
          capability = {
            definition,
            adapter,
            manifest: capabilityManifest(definition),
            claims: () => []
          }
        } catch (error) {
          capability = previous.get(source)
          const reason = typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string' && /^E[A-Z]+$/u.test(error.code)
            ? 'unreadable' : 'invalid_metadata'
          issues.push({ code: 'invalid_skill', source: sourceInfo, retained: capability !== undefined, reason })
        }
        if (capability === undefined) continue
        snapshots.set(source, capability)
        const id = capability.definition.id
        const prior = sources[id]
        if (prior !== undefined) {
          issues.push({ code: 'skill_conflict', capability_id: id, source: sourceInfo, selected_source: prior })
          continue
        }
        selected.set(id, capability)
        sources[id] = sourceInfo
      }
    }
  }
  const unchanged = async (): Promise<boolean> => {
    // Retry incomplete discovery, including unreadable files whose permissions may change.
    if (issues.some(issue => issue.code === 'invalid_skill')) return false
    for (const [path, previous] of signatures) {
      try {
        if (signature(await lstat(path, { bigint: true })) !== previous) return false
      } catch (error) { if (!missing(error) || previous !== undefined) return false }
    }
    return true
  }
  return { unchanged, capabilities: [...selected.values()].sort((left, right) => left.definition.id.localeCompare(right.definition.id)), snapshots, sources, issues }
}

function skillFiles(workspace: string, root: string): { readonly files: readonly string[]; readonly file_list_truncated: boolean } {
  let canonicalRoot: string
  try {
    canonicalRoot = realpathSync(root)
  } catch {
    return { files: [], file_list_truncated: false }
  }
  if (!inside(workspace, canonicalRoot)) return { files: [], file_list_truncated: false }
  const files: string[] = []
  let remainingDirectories = 256
  const visit = (path: string, depth: number): boolean => {
    if (depth > 32 || remainingDirectories === 0) return true
    remainingDirectories--
    let entries
    try { entries = readdirSync(path, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name)) }
    catch { return false }
    for (const entry of entries) {
      if (files.length > 10) return true
      if (entry.isSymbolicLink()) continue
      const target = resolve(path, entry.name)
      if (!inside(canonicalRoot, target)) continue
      if (entry.isDirectory()) {
        if (visit(target, depth + 1)) return true
      } else if (entry.isFile() && target !== resolve(canonicalRoot, 'SKILL.md')) {
        files.push(relative(canonicalRoot, target).replaceAll(sep, '/'))
      }
    }
    return files.length > 10
  }
  const truncated = visit(canonicalRoot, 0)
  return { files: files.slice(0, 10), file_list_truncated: truncated }
}

function signature(info: BigIntStats): string {
  return `${info.dev}/${info.ino}/${info.mode}/${info.size}/${info.mtimeNs}/${info.ctimeNs}`
}

function missing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')
}

function inside(root: string, candidate: string): boolean {
  const relation = relative(root, candidate)
  return relation === '' || !isAbsolute(relation) && relation !== '..' && !relation.startsWith(`..${sep}`)
}
