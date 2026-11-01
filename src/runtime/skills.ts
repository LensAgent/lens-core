import { skillOutput } from './tool-outputs.js'
import { structuredOutput } from './tool-schema.js'
import { skillInput } from './tool-inputs.js'
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { createHash } from 'node:crypto'
import { parse } from 'yaml'
import type { CapabilityAdapter, CapabilityOutput } from '../core/domain.js'
import type { RegisteredCapability } from './capabilities.js'
import { capabilityManifest } from './manifests.js'

const roots = ['skills', '.agents/skills', '.codex/skills'] as const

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
}

export function workspaceSkills(workspacePaths: readonly string[]): readonly RegisteredCapability[] {
  return scanWorkspaceSkills(workspacePaths).capabilities
}

export function scanWorkspaceSkills(workspacePaths: readonly string[], previous: ReadonlyMap<string, RegisteredCapability> = new Map(),
  options: { readonly extraRoots?: readonly string[]; readonly exclude?: readonly string[] } = {}): SkillScan {
  const selected = new Map<string, RegisteredCapability>()
  const snapshots = new Map<string, RegisteredCapability>()
  const sources: Record<string, SkillSource> = {}
  const issues: SkillIssue[] = []
  for (const [index, workspacePath] of workspacePaths.entries()) {
    const workspace = realpathSync(resolve(workspacePath))
    const exclusions = (options.exclude ?? []).flatMap(entry => {
      const path = resolve(workspace, entry)
      try {
        const canonical = realpathSync(path)
        return inside(workspace, canonical) ? [path, canonical] : [path]
      } catch (error) { if (missing(error)) return [path]; throw error }
    })
    const excluded = (path: string): boolean => exclusions.some(entry => inside(entry, path))
    for (const rootName of new Set([...roots, ...(options.extraRoots ?? [])])) {
      const root = resolve(workspace, rootName)
      if (!inside(workspace, root) || excluded(root) || !directory(root)) continue
      const canonicalRoot = realpathSync(root)
      if (!inside(workspace, canonicalRoot) || excluded(canonicalRoot)) continue
      for (const entry of readdirSync(root, { withFileTypes: true }).filter((item) => item.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
        const source = resolve(root, entry.name, 'SKILL.md')
        if (excluded(source)) continue
        let sourceInfo: SkillSource = { workspace_index: index + 1, path: relative(workspace, source).replaceAll(sep, '/') }
        let capability: RegisteredCapability | undefined
        try {
          if (!file(source)) continue
          const canonical = realpathSync(source)
          if (!inside(workspace, canonical) || excluded(canonical)) continue
          sourceInfo = { workspace_index: index + 1, path: relative(workspace, canonical).replaceAll(sep, '/') }
          const content = readFileSync(canonical, 'utf8').trim()
          const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(content)
          if (/^---\r?\n/u.test(content) && frontmatter === null) throw new Error('Skill frontmatter is incomplete.')
          const metadata: unknown = frontmatter === null ? {} : parse(frontmatter[1] ?? '')
          if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) throw new Error('Skill metadata must be an object.')
          const values = metadata as Readonly<Record<string, unknown>>
          if (values.name !== undefined && (typeof values.name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(values.name))) throw new Error('Skill name is invalid.')
          if (values.description !== undefined && typeof values.description !== 'string') throw new Error('Skill description must be a string.')
          const name = typeof values.name === 'string' ? values.name : entry.name.replace(/[^A-Za-z0-9._-]/g, '-').replace(/^-+|-+$/g, '')
          if (name.length === 0) continue
          const id = `skill:${name}`
          const title = /^#\s+(.+)$/m.exec(content)?.[1]?.trim() ?? name
          const promptText = [
            `Skill: ${title}`,
            `Source: ${relative(workspace, canonical).replaceAll(sep, '/')}`,
            `Base directory: ${dirname(canonical)}`,
            `Content-Digest: ${createHash('sha256').update(content).digest('hex')}`,
            '',
            content
          ].join('\n')
          const adapter: CapabilityAdapter = {
            id: `skill.${name}`,
            execute: () => Promise.resolve<CapabilityOutput>(structuredOutput({ instructions: promptText, base_directory: dirname(canonical), ...skillFiles(dirname(canonical)) }))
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
            outputLimitBytes: 262144,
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
  return { capabilities: [...selected.values()].sort((left, right) => left.definition.id.localeCompare(right.definition.id)), snapshots, sources, issues }
}

function skillFiles(root: string): { readonly files: readonly string[]; readonly file_list_truncated: boolean } {
  const files: string[] = []
  const visit = (path: string): void => {
    for (const entry of readdirSync(path, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name))) {
      if (files.length > 10) return
      if (entry.isSymbolicLink()) continue
      const target = resolve(path, entry.name)
      if (entry.isDirectory()) visit(target)
      else if (entry.isFile() && target !== resolve(root, 'SKILL.md')) files.push(relative(root, target).replaceAll(sep, '/'))
    }
  }
  visit(root)
  return { files: files.slice(0, 10), file_list_truncated: files.length > 10 }
}

function directory(path: string): boolean {
  try { return lstatSync(path).isDirectory() } catch (error) { if (missing(error)) return false; throw error }
}

function file(path: string): boolean {
  try { return lstatSync(path).isFile() } catch (error) { if (missing(error)) return false; throw error }
}

function missing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')
}

function inside(root: string, candidate: string): boolean {
  const relation = relative(root, candidate)
  return relation === '' || !isAbsolute(relation) && relation !== '..' && !relation.startsWith(`..${sep}`)
}
