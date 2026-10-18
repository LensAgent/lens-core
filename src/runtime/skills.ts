import { skillOutput } from './tool-outputs.js'
import { structuredOutput } from './tool-schema.js'
import { skillInput } from './tool-inputs.js'
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { dirname, relative, resolve, sep } from 'node:path'
import { createHash } from 'node:crypto'
import { parse } from 'yaml'
import type { CapabilityAdapter, CapabilityOutput } from '../core/domain.js'
import type { RegisteredCapability } from './capabilities.js'
import { capabilityManifest } from './manifests.js'

const roots = ['skills', '.agents/skills', '.codex/skills'] as const

export function workspaceSkills(workspacePaths: readonly string[]): readonly RegisteredCapability[] {
  const selected = new Map<string, RegisteredCapability>()
  for (const workspacePath of workspacePaths) {
    const workspace = realpathSync(resolve(workspacePath))
    for (const rootName of roots) {
      const root = resolve(workspace, rootName)
      if (!directory(root)) continue
      for (const entry of readdirSync(root, { withFileTypes: true }).filter((item) => item.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
        const source = resolve(root, entry.name, 'SKILL.md')
        if (!file(source)) continue
        const canonical = realpathSync(source)
        if (!inside(workspace, canonical)) continue
        const content = readFileSync(canonical, 'utf8').trim()
        const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(content)
        const metadata: unknown = frontmatter === null ? {} : parse(frontmatter[1] ?? '')
        if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) throw new Error('Skill metadata must be an object.')
        const values = metadata as Readonly<Record<string, unknown>>
        if (values.name !== undefined && (typeof values.name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(values.name))) throw new Error('Skill name is invalid.')
        if (values.description !== undefined && typeof values.description !== 'string') throw new Error('Skill description must be a string.')
        const name = typeof values.name === 'string' ? values.name : entry.name.replace(/[^A-Za-z0-9._-]/g, '-').replace(/^-+|-+$/g, '')
        if (name.length === 0) continue
        const id = `skill:${name}`
        if (selected.has(id)) continue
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
          execute: () => Promise.resolve<CapabilityOutput>(structuredOutput({ instructions: promptText, base_directory: dirname(canonical), files: skillFiles(dirname(canonical)) }))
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
        selected.set(id, {
          definition,
          adapter,
          manifest: capabilityManifest(definition),
          claims: () => []
        })
      }
    }
  }
  return [...selected.values()].sort((left, right) => left.definition.id.localeCompare(right.definition.id))
}

function skillFiles(root: string): readonly string[] {
  const files: string[] = []
  const visit = (path: string): void => {
    for (const entry of readdirSync(path, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name))) {
      if (files.length === 10) return
      if (entry.isSymbolicLink()) continue
      const target = resolve(path, entry.name)
      if (entry.isDirectory()) visit(target)
      else if (entry.isFile() && target !== resolve(root, 'SKILL.md')) files.push(relative(root, target).replaceAll(sep, '/'))
    }
  }
  visit(root)
  return files
}

function directory(path: string): boolean {
  try { return lstatSync(path).isDirectory() } catch { return false }
}

function file(path: string): boolean {
  try { return lstatSync(path).isFile() } catch { return false }
}

function inside(root: string, candidate: string): boolean {
  const relation = relative(root, candidate)
  return relation === '' || relation !== '..' && !relation.startsWith(`..${sep}`)
}
