import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { workspaceSkills } from '../src/runtime/skills.ts'
import { KernelAdapter, kernelCapabilities } from '../src/runtime/kernel-capabilities.ts'
import { CapabilityRegistry } from '../src/runtime/capabilities.ts'
import { adapterTarget } from '../src/runtime/manifests.ts'
import { ContextEngine } from '../src/runtime/context.ts'
import { resolveProfile } from '../src/runtime/profile.ts'
import { openDatabase } from '../src/store/database.ts'
import { Store } from '../src/store/store.ts'
import { EventBus } from '../src/runtime/events.ts'

const { AbortSignal } = globalThis

test('Skill catalog metadata, explicit loading, resources and restart persistence', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'lens-skills-')))
  let store
  t.after(async () => { await store?.close(); await rm(root, { recursive: true, force: true }) })
  const directory = join(root, '.agents', 'skills', 'folder-name')
  await mkdir(join(directory, 'scripts'), { recursive: true })
  await writeFile(join(directory, 'SKILL.md'), '---\nname: declared-name\ndescription: >\n  Explain package behavior\n  and verify changes.\n---\n# Package checks\n\nUse the helper in scripts/check.ps1.\n')
  await writeFile(join(directory, 'scripts', 'check.ps1'), 'Write-Output fixture\n')
  const registry = new CapabilityRegistry(adapterTarget('node'))
  for (const skill of workspaceSkills([root])) registry.register(skill)
  store = new Store(openDatabase(root, 'test.db'), new EventBus('test', { maxBufferedEvents: 10, maxBufferedBytes: 100000 }, () => 0))
  const project = store.createProject('skills', [root])
  const task = store.createTask(project.id, 'skills')
  const session = store.createSession(project.id, task.id, 'skills')
  const agent = store.createAgent(project.id, { taskId: task.id, sessionId: session.id, workspaceId: store.listWorkspaces(project.id)[0].id,
    name: 'reader', model: 'test/model', modelReasoningEffort: 'none', policyPreset: 'Read', capabilities: { skill: 'read_only', 'skill:declared-name': 'read_only' }, loadedCapabilities: ['skill'] })
  const kernel = new KernelAdapter(store, registry, {}, () => {}, async () => {}, async () => {})
  for (const capability of kernelCapabilities(kernel)) registry.register(capability)
  const invocation = { callId: 'skill-call', capabilityId: 'skill', projectId: project.id, agentId: agent.id, workspaceId: agent.workspace_id,
    workspacePaths: [root], arguments: {}, signal: AbortSignal.timeout(5000) }
  const listed = (await registry.execute(invocation)).content.skills
  assert.equal(listed.length, 1)
  assert.equal(listed[0].name, 'declared-name')
  assert.ok(listed[0].description.includes('Explain package behavior and verify changes.'))
  assert.equal(listed[0].loaded, false)
  const loaded = (await registry.execute({ ...invocation, arguments: { name: 'declared-name' } })).content
  assert.ok(loaded.instructions.includes('Use the helper'))
  assert.equal(loaded.base_directory, directory)
  assert.deepEqual(loaded.files, ['scripts/check.ps1'])
  assert.equal(loaded.file_list_sampled, true)
  assert.equal(store.listCapabilities(project.id, agent.id).find(item => item.capability_id === 'skill:declared-name').loaded, true)
  const messages = new ContextEngine(store, registry).prepare(project.id, agent.id, {}, 100000, resolveProfile({})).messages
  assert.ok(messages.some(message => message.content.includes('Use the helper')))
  await assert.rejects(registry.execute({ ...invocation, arguments: { name: 'not-assigned' } }), { code: 'SKILL_NOT_AVAILABLE' })
  await store.close()
  store = new Store(openDatabase(root, 'test.db'), new EventBus('reopen', { maxBufferedEvents: 10, maxBufferedBytes: 100000 }, () => 0))
  assert.equal(store.listCapabilities(project.id, agent.id).find(item => item.capability_id === 'skill:declared-name').loaded, true)
})
