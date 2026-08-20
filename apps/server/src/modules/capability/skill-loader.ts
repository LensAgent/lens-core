import { closeSync, lstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { relative, resolve, sep } from 'node:path'
import { lensError } from '../../../../../packages/contracts/src/index.js'
import { digestBytes, digestJson } from '../../shared/codec.js'

export interface WorkspaceSkill {
  readonly id: string
  readonly name: string
  readonly workspaceRoot: string
  readonly sourcePath: string
  readonly relativePath: string
  readonly version: string
  readonly discoveryDigest: string
}

export interface LoadedWorkspaceSkill extends WorkspaceSkill {
  readonly digest: string
  readonly promptText: string
}

export interface WorkspaceSkillConflict {
  readonly id: string
  readonly selectedRelativePath: string
  readonly selectedDiscoveryDigest: string
  readonly ignoredRelativePath: string
}

export interface WorkspaceSkillDiscovery {
  readonly skills: readonly WorkspaceSkill[]
  readonly conflicts: readonly WorkspaceSkillConflict[]
}

const SKILL_ROOTS = Object.freeze(['skills', '.agents/skills', '.codex/skills'])
const METADATA_READ_BYTES = 8192
const CONTENT_CACHE = new Map<string, { readonly identity: string; readonly skill: LoadedWorkspaceSkill }>()

export function discoverWorkspaceSkills(workspaceRoot: string): WorkspaceSkillDiscovery {
  const root = realpathSync(resolve(workspaceRoot))
  const selected = new Map<string, WorkspaceSkill>()
  const conflicts: WorkspaceSkillConflict[] = []
  for (const relativeRoot of SKILL_ROOTS) {
    const absoluteRoot = resolve(root, relativeRoot)
    if (!isDirectoryWithoutLinks(absoluteRoot)) continue
    const entries = readdirSync(absoluteRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .sort((left, right) => compareCodePoint(left.name, right.name))
    for (const entry of entries) {
      const skillPath = resolve(absoluteRoot, entry.name, 'SKILL.md')
      if (!isFileWithoutLinks(skillPath)) continue
      const sourcePath = realpathSync(skillPath)
      if (!isWithin(root, sourcePath)) continue
      const normalizedName = normalizeSkillName(entry.name)
      if (normalizedName.length === 0) continue
      const id = `skill:${normalizedName}`
      const relativePath = relative(root, skillPath).replaceAll(sep, '/')
      const existing = selected.get(id)
      if (existing !== undefined) {
        conflicts.push({
          id,
          selectedRelativePath: existing.relativePath,
          selectedDiscoveryDigest: existing.discoveryDigest,
          ignoredRelativePath: relativePath
        })
        continue
      }
      const name = firstHeading(readMetadataPrefix(skillPath)) ?? normalizedName
      selected.set(id, {
        id,
        name,
        workspaceRoot: root,
        sourcePath,
        relativePath,
        version: '1.0.0',
        discoveryDigest: digestJson({ version: 'workspace-skill-discovery-v1', id, relative_path: relativePath, name })
      })
    }
  }
  return {
    skills: [...selected.values()].sort((left, right) => compareCodePoint(left.id, right.id)),
    conflicts
  }
}

export function loadWorkspaceSkill(skill: WorkspaceSkill): LoadedWorkspaceSkill {
  const sourcePath = resolveSkillSource(skill)
  const content = readFileSync(sourcePath)
  const digest = digestBytes(content)
  const cached = CONTENT_CACHE.get(sourcePath)
  if (cached?.identity === digest) return cached.skill
  const name = firstHeading(content.toString('utf8')) ?? skill.name
  const loaded = Object.freeze({
    ...skill,
    name,
    digest,
    promptText: [
      `Skill: ${name}`,
      `Source: ${skill.relativePath}`,
      `Content-Digest: ${digest}`,
      '',
      content.toString('utf8').trim()
    ].join('\n')
  })
  CONTENT_CACHE.set(sourcePath, { identity: digest, skill: loaded })
  return loaded
}

function readMetadataPrefix(path: string): string {
  const descriptor = openSync(path, 'r')
  try {
    const buffer = Buffer.alloc(METADATA_READ_BYTES)
    const bytes = readSync(descriptor, buffer, 0, buffer.byteLength, 0)
    return buffer.subarray(0, bytes).toString('utf8')
  } finally {
    closeSync(descriptor)
  }
}

function firstHeading(content: string): string | null {
  for (const line of content.split(/\r?\n/u)) {
    const match = /^#\s+(.+?)\s*$/u.exec(line)
    if (match?.[1] !== undefined && match[1].length > 0) return match[1]
  }
  return null
}

function normalizeSkillName(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/gu, '-').replace(/^-+|-+$/gu, '')
}

function compareCodePoint(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function isDirectoryWithoutLinks(path: string): boolean {
  try {
    return lstatSync(path).isDirectory()
  } catch {
    return false
  }
}

function isFileWithoutLinks(path: string): boolean {
  try {
    return lstatSync(path).isFile()
  } catch {
    return false
  }
}

function resolveSkillSource(skill: WorkspaceSkill): string {
  try {
    const sourcePath = realpathSync(skill.sourcePath)
    if (!isWithin(skill.workspaceRoot, sourcePath) || !statSync(sourcePath).isFile()) {
      throw new TypeError('The Skill source is outside the workspace.')
    }
    return sourcePath
  } catch (cause) {
    throw lensError('CAPABILITY_UNAVAILABLE', 'The Skill source is unavailable.', 422, { cause })
  }
}

function isWithin(root: string, candidate: string): boolean {
  const relation = relative(root, candidate)
  return relation === '' || relation !== '..' && !relation.startsWith(`..${sep}`)
}
