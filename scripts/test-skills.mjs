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
import { compileModelRequest } from '../src/runtime/model.ts'
import { resolveProfile } from '../src/runtime/profile.ts'
import { openDatabase } from '../src/store/database.ts'
import { Store } from '../src/store/store.ts'
import { EventBus } from '../src/runtime/events.ts'

const { AbortSignal } = globalThis

test('Skill catalog, prompt prefix stability, refresh, unloading and restart persistence', async t => {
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
  store.createOverride(project.id, agent.id, 'agent', agent.id, 'Agent-specific instructions')
  const context = new ContextEngine(store, registry)
  const profile = resolveProfile({})
  const messages = context.prepare(project.id, agent.id, {}, 100000, profile).messages
  assert.ok(messages.some(message => message.content.includes('Use the helper')))
  assert.equal(messages[0].content, profile.value.systemPrompt.content)
  assert.equal(messages.at(-1).content, 'Agent-specific instructions')

  const laterDirectory = join(root, '.agents', 'skills', 'later')
  await mkdir(laterDirectory)
  await writeFile(join(laterDirectory, 'SKILL.md'), '---\nname: z-later\n---\n# Later skill\n\nVerify the final result.\n')
  registry.register(workspaceSkills([root]).find(skill => skill.definition.id === 'skill:z-later'))
  store.replaceCapabilities(project.id, agent.id,
    { 'skill:z-later': 'read_only', skill: 'read_only', 'skill:declared-name': 'read_only' },
    ['skill:declared-name', 'skill'])
  await registry.execute({ ...invocation, arguments: { name: 'z-later' } })
  const appended = context.prepare(project.id, agent.id, {}, 100000, profile).messages
  assert.deepEqual(appended.slice(0, 2), messages.slice(0, 2))
  assert.equal(appended.length, messages.length + 1)
  assert.ok(appended[2].content.includes('Verify the final result.'))
  assert.deepEqual(appended.at(-1), messages.at(-1))

  const modelConfig = { providers: { test: { adapter: '@ai-sdk/openai-compatible', options: {}, models: { model: {} }, promptCache: { mode: 'implicit' } } },
    providerPromptCache: { enabled: true, minimumEligiblePrefixTokens: 1 } }
  const modelRequest = { model: agent.model, reasoningEffort: null, tools: [], signal: invocation.signal }
  const before = compileModelRequest({ ...modelRequest, messages }, modelConfig)
  const after = compileModelRequest({ ...modelRequest, messages: appended }, modelConfig, { request: before })
  assert.deepEqual(after.messages.slice(0, 2), before.messages.slice(0, 2))
  assert.equal(after.cachePlan.entries[1].prefixDigest, before.cachePlan.entries[1].prefixDigest)

  await writeFile(join(directory, 'SKILL.md'), '---\nname: declared-name\n---\n# Package checks\n\nUse the updated package checks.\n')
  registry.removeKind('skill')
  for (const skill of workspaceSkills([root])) registry.register(skill)
  const refreshed = context.prepare(project.id, agent.id, {}, 100000, profile).messages
  assert.ok(refreshed[1].content.includes('Use the updated package checks.'))
  assert.equal(refreshed.some(message => message.content.includes('Use the helper')), false)
  assert.deepEqual(refreshed.slice(2), appended.slice(2))

  store.setCapabilityLoaded(project.id, agent.id, 'skill:z-later', false)
  const unloaded = context.prepare(project.id, agent.id, {}, 100000, profile).messages
  assert.deepEqual(unloaded, [refreshed[0], refreshed[1], refreshed[3]])
  assert.equal(unloaded.some(message => message.content.includes('Verify the final result.')), false)
  await assert.rejects(registry.execute({ ...invocation, arguments: { name: 'not-assigned' } }), { code: 'SKILL_NOT_AVAILABLE' })
  await store.close()
  store = new Store(openDatabase(root, 'test.db'), new EventBus('reopen', { maxBufferedEvents: 10, maxBufferedBytes: 100000 }, () => 0))
  assert.equal(store.listCapabilities(project.id, agent.id).find(item => item.capability_id === 'skill:declared-name').loaded, true)
})
