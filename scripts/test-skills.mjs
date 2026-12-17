import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { scanWorkspaceSkills, workspaceSkills } from '../src/runtime/skills.ts'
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

test('Project Skill disabling persists, removes active instructions and blocks loading and execution', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'lens-disabled-skill-')))
  let db = openDatabase(root, 'test.db')
  let store = new Store(db, new EventBus('test', { maxBufferedEvents: 20, maxBufferedBytes: 100000 }, () => 0))
  t.after(async () => { await store?.close(); await rm(root, { recursive: true, force: true }) })
  const folder = join(root, 'skills', 'fixture')
  await mkdir(folder, { recursive: true })
  await writeFile(join(folder, 'SKILL.md'), '# Fixture\nSensitive fixture instructions.\n')
  const project = store.createProject('project one', [root])
  const other = store.createProject('project two', [root])
  const task = store.createTask(project.id, 'task')
  const session = store.createSession(project.id, task.id, 'session')
  const input = { taskId: task.id, sessionId: session.id, name: 'agent', model: 'test/model', modelReasoningEffort: 'none', policyPreset: 'Read',
    capabilities: { skill: 'read_only', 'skill:fixture': 'read_only' }, loadedCapabilities: ['skill', 'skill:fixture'] }
  const agent = store.createAgent(project.id, input)
  const registry = new CapabilityRegistry(adapterTarget('node'), id => store.isSkillDisabled(project.id, id))
  for (const skill of workspaceSkills([root])) registry.register(skill)
  for (const capability of kernelCapabilities(new KernelAdapter(store, registry, {}, () => {}, async () => {}, async () => {}))) registry.register(capability)
  const context = new ContextEngine(store, registry)
  const prepare = () => context.prepare(project.id, agent.id, {}, 100000, resolveProfile({})).messages
  assert.ok(prepare().some(message => message.content.includes('Sensitive fixture instructions.')))
  const oldContextRevision = store.getAgent(project.id, agent.id).context_revision
  const change = store.replaceDisabledSkills(project.id, project.revision, ['skill:fixture', 'skill:missing'])
  assert.equal(change.project_revision, project.revision + 1)
  assert.deepEqual(store.disabledSkills(project.id), ['skill:fixture', 'skill:missing'])
  assert.deepEqual(store.disabledSkills(other.id), [])
  assert.ok(store.getAgent(project.id, agent.id).context_revision > oldContextRevision)
  assert.equal(prepare().some(message => message.content.includes('Sensitive fixture instructions.')), false)
  assert.ok(store.exportState().context_items.some(item => item.agent_id === agent.id && String(item.content).includes('Sensitive fixture instructions.')))
  assert.equal(store.listCapabilities(project.id, agent.id).some(item => item.capability_id === 'skill:fixture'), false)
  assert.equal(registry.list().some(entry => entry.id === 'skill:fixture'), false)
  assert.ok(registry.discoveredSkills().some(entry => entry.id === 'skill:fixture'))
  const otherRegistry = new CapabilityRegistry(adapterTarget('node'), id => store.isSkillDisabled(other.id, id))
  for (const skill of workspaceSkills([root])) otherRegistry.register(skill)
  assert.equal(otherRegistry.get('skill:fixture').id, 'skill:fixture')
  assert.throws(() => registry.get('skill:fixture'), { code: 'SKILL_DISABLED' })
  assert.throws(() => store.setCapabilityLoaded(project.id, agent.id, 'skill:fixture', true), { code: 'SKILL_DISABLED' })
  assert.throws(() => store.replaceCapabilities(project.id, agent.id, input.capabilities, []), { code: 'SKILL_DISABLED' })
  assert.throws(() => store.createAgent(project.id, input), { code: 'SKILL_DISABLED' })
  assert.throws(() => store.replaceDisabledSkills(project.id, project.revision, []), { code: 'REVISION_CONFLICT' })
  const invocation = { callId: 'fixture', capabilityId: 'skill', projectId: project.id, agentId: agent.id,
    workspaceId: store.defaultWorkspace(project.id).id, workspacePaths: [root], arguments: { name: 'fixture' }, signal: AbortSignal.timeout(5000) }
  await assert.rejects(registry.execute(invocation), { code: 'SKILL_DISABLED' })
  await store.close()
  db = openDatabase(root, 'test.db')
  store = new Store(db, new EventBus('reopen', { maxBufferedEvents: 20, maxBufferedBytes: 100000 }, () => 0))
  assert.deepEqual(store.disabledSkills(project.id), ['skill:fixture', 'skill:missing'])
  assert.throws(() => registry.get('skill:fixture'), { code: 'SKILL_DISABLED' })
  store.replaceDisabledSkills(project.id, change.project_revision, [])
  assert.ok(registry.list().some(entry => entry.id === 'skill:fixture'))
  assert.equal(store.listCapabilities(project.id, agent.id).some(item => item.capability_id === 'skill:fixture'), false)
  store.replaceDisabledSkills(other.id, other.revision, ['skill:fixture'])
  db.prepare('DELETE FROM projects WHERE id = ?').run(other.id)
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM project_disabled_skills WHERE project_id = ?').get(other.id).count, 0)
})

test('discovery signatures detect creation, edits and removal between model steps', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lens-skill-change-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const scan = () => scanWorkspaceSkills([root])
  const absent = scan()
  assert.equal(await absent.unchanged(), true)
  const skill = join(root, 'skills', 'example')
  await mkdir(skill, { recursive: true })
  assert.equal(await absent.unchanged(), false)
  const empty = scan()
  await writeFile(join(skill, 'SKILL.md'), '# First')
  assert.equal(await empty.unchanged(), false)
  const installed = scan()
  assert.equal(await installed.unchanged(), true)
  await writeFile(join(skill, 'SKILL.md'), '# Other')
  assert.equal(await installed.unchanged(), false)
  const changed = scan()
  await rm(join(skill, 'SKILL.md'))
  assert.equal(await changed.unchanged(), false)
})

test('Skill instructions append in load order and preserve snapshots across refresh and restart', async t => {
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
  const agent = store.createAgent(project.id, { taskId: task.id, sessionId: session.id,
    name: 'reader', model: 'test/model', modelReasoningEffort: 'none', policyPreset: 'Read', capabilities: { skill: 'read_only', 'skill:declared-name': 'read_only' }, loadedCapabilities: ['skill'] })
  const kernel = new KernelAdapter(store, registry, {}, () => {}, async () => {}, async () => {})
  for (const capability of kernelCapabilities(kernel)) registry.register(capability)
  const invocation = { callId: 'skill-call', capabilityId: 'skill', projectId: project.id, agentId: agent.id, workspaceId: store.defaultWorkspace(project.id).id,
    workspacePaths: [root], arguments: {}, signal: AbortSignal.timeout(5000) }
  const listed = (await registry.execute(invocation)).content.skills
  assert.equal(listed.length, 1)
  assert.equal(listed[0].name, 'declared-name')
  assert.ok(listed[0].description.includes('Explain package behavior and verify changes.'))
  assert.equal(listed[0].loaded, false)
  const loaded = (await registry.execute({ ...invocation, arguments: { name: 'declared-name' } })).content
  assert.equal(loaded.instructions, undefined)
  assert.equal(loaded.base_directory, directory)
  assert.deepEqual(loaded.files, ['scripts/check.ps1'])
  assert.equal(loaded.file_list_sampled, true)
  assert.equal(store.listCapabilities(project.id, agent.id).find(item => item.capability_id === 'skill:declared-name').loaded, true)
  store.createOverride(project.id, agent.id, 'agent', agent.id, 'Agent-specific instructions')
  const context = new ContextEngine(store, registry)
  const profile = resolveProfile({})
  store.enqueueMessage(project.id, agent.id, 'Existing user conversation')
  const run = store.claimRun(project.id, agent.id)
  for (const pending of run.pending) store.consumePending(project.id, pending.id)
  store.appendAssistantMessage(project.id, agent.id, run.step.id, 'Existing assistant response')
  store.finishStep(project.id, run.step.id, 'success')
  const messages = context.prepare(project.id, agent.id, {}, 100000, profile).messages
  assert.ok(messages.some(message => message.content.includes('Use the helper')))
  assert.equal(messages[0].content, profile.value.systemPrompt.content)
  assert.ok(messages[1].content.startsWith('Project workspaces'))
  assert.equal(messages[2].content, 'Agent-specific instructions')
  assert.equal(messages.at(-2).content, 'Existing assistant response')
  assert.ok(messages.at(-1).content.includes('Use the helper'))
  assert.equal(messages.at(-1).metadata.purpose, 'skill')
  assert.deepEqual(context.prepare(project.id, agent.id, {}, 100000, profile).messages, messages)

  const laterDirectory = join(root, '.agents', 'skills', 'later')
  await mkdir(laterDirectory)
  await writeFile(join(laterDirectory, 'SKILL.md'), '---\nname: a-later\n---\n# Later skill\n\nVerify the final result.\n')
  registry.register(workspaceSkills([root]).find(skill => skill.definition.id === 'skill:a-later'))
  store.replaceCapabilities(project.id, agent.id,
    { 'skill:a-later': 'read_only', skill: 'read_only', 'skill:declared-name': 'read_only' },
    ['skill:declared-name', 'skill'])
  await registry.execute({ ...invocation, arguments: { name: 'a-later' } })
  const appended = context.prepare(project.id, agent.id, {}, 100000, profile).messages
  assert.deepEqual(appended.slice(0, messages.length), messages)
  assert.equal(appended.length, messages.length + 1)
  assert.ok(appended.at(-1).content.includes('Verify the final result.'))

  const modelConfig = { providers: { test: { adapter: '@ai-sdk/openai-compatible', options: {}, models: { model: {} }, promptCache: { mode: 'implicit' } } },
    providerPromptCache: { enabled: true, minimumEligiblePrefixTokens: 1 } }
  const modelRequest = { model: agent.model, reasoningEffort: null, tools: [], signal: invocation.signal }
  const before = compileModelRequest({ ...modelRequest, messages }, modelConfig)
  const after = compileModelRequest({ ...modelRequest, messages: appended }, modelConfig, { request: before })
  assert.deepEqual(after.messages.slice(0, before.messages.length), before.messages)
  assert.equal(after.cachePlan.entries[before.cachePlan.entries.length - 1].prefixDigest, before.cachePlan.entries.at(-1).prefixDigest)

  await writeFile(join(directory, 'SKILL.md'), '---\nname: declared-name\n---\n# Package checks\n\nUse the updated package checks.\n')
  registry.removeKind('skill')
  for (const skill of workspaceSkills([root])) registry.register(skill)
  const refreshed = context.prepare(project.id, agent.id, {}, 100000, profile).messages
  assert.deepEqual(refreshed, appended)
  await registry.execute({ ...invocation, arguments: { name: 'declared-name' } })
  assert.deepEqual(context.prepare(project.id, agent.id, {}, 100000, profile).messages, appended)
  registry.removeKind('skill')
  assert.deepEqual(context.prepare(project.id, agent.id, {}, 100000, profile).messages, appended)
  for (const skill of workspaceSkills([root])) registry.register(skill)

  store.setCapabilityLoaded(project.id, agent.id, 'skill:a-later', false)
  const unloaded = context.prepare(project.id, agent.id, {}, 100000, profile).messages
  assert.deepEqual(unloaded, messages)
  assert.equal(unloaded.some(message => message.content.includes('Verify the final result.')), false)
  store.setCapabilityLoaded(project.id, agent.id, 'skill:declared-name', false)
  store.setCapabilityLoaded(project.id, agent.id, 'skill:declared-name', true)
  const reloaded = context.prepare(project.id, agent.id, {}, 100000, profile).messages
  assert.ok(reloaded.at(-1).content.includes('Use the updated package checks.'))
  assert.equal(reloaded.some(message => message.content.includes('Use the helper')), false)
  const covered = store.contextSource(project.id, agent.id).items.filter(item => item.role !== 'system').map(item => item.id)
  store.compactContext(project.id, agent.id, 'Earlier conversation summary', covered, store.getAgent(project.id, agent.id).context_revision)
  const compacted = context.prepare(project.id, agent.id, {}, 100000, profile).messages
  assert.equal(compacted.filter(message => message.metadata?.purpose === 'skill').length, 1)
  assert.deepEqual(compacted.find(message => message.metadata?.purpose === 'skill'), reloaded.at(-1))
  await assert.rejects(registry.execute({ ...invocation, arguments: { name: 'not-assigned' } }), { code: 'SKILL_NOT_AVAILABLE' })
  await store.close()
  store = new Store(openDatabase(root, 'test.db'), new EventBus('reopen', { maxBufferedEvents: 10, maxBufferedBytes: 100000 }, () => 0))
  assert.equal(store.listCapabilities(project.id, agent.id).find(item => item.capability_id === 'skill:declared-name').loaded, true)
  assert.deepEqual(new ContextEngine(store, registry).prepare(project.id, agent.id, {}, 100000, profile).messages, compacted)
})

test('Skills wait for all tool results and retain load order through search, initialization and management', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'lens-skill-batch-')))
  let store
  t.after(async () => { await store?.close(); await rm(root, { recursive: true, force: true }) })
  for (const name of ['a-first-id', 'z-first-load']) {
    const directory = join(root, 'skills', name)
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'SKILL.md'), `# ${name}\nFollow the ${name} instructions.\n`)
  }
  const registry = new CapabilityRegistry(adapterTarget('node'))
  for (const skill of workspaceSkills([root])) registry.register(skill)
  store = new Store(openDatabase(root, 'test.db'), new EventBus('test', { maxBufferedEvents: 10, maxBufferedBytes: 100000 }, () => 0))
  const project = store.createProject('skill batch', [root])
  const task = store.createTask(project.id, 'skill batch')
  const session = store.createSession(project.id, task.id, 'skill batch')
  const capabilities = { skill: 'read_only', capability_load: 'read_only', 'skill:a-first-id': 'read_only', 'skill:z-first-load': 'read_only' }
  const create = loadedCapabilities => store.createAgent(project.id, { taskId: task.id, sessionId: session.id,
    name: 'reader', model: 'test/model', modelReasoningEffort: 'none', policyPreset: 'Read', capabilities, loadedCapabilities })
  const agent = create(['skill', 'capability_load'])
  const kernel = new KernelAdapter(store, registry, {}, () => {}, async () => {}, async () => {})
  for (const capability of kernelCapabilities(kernel)) registry.register(capability)
  const context = new ContextEngine(store, registry)
  const profile = resolveProfile({})
  const prepare = id => context.prepare(project.id, id, {}, 100000, profile).messages
  store.enqueueMessage(project.id, agent.id, 'Load both instructions')
  const run = store.claimRun(project.id, agent.id)
  for (const pending of run.pending) store.consumePending(project.id, pending.id)
  const requests = [{ id: 'skill-load', name: 'skill', arguments: { name: 'z-first-load' } },
    { id: 'skill-search', name: 'capability_load', arguments: { capability_ids: ['skill:a-first-id'] } }]
  store.appendToolCalls(project.id, agent.id, run.step.id, requests)
  const calls = requests.map((request, ordinal) => store.createCall(project.id, { workspaceId: store.defaultWorkspace(project.id).id, agentId: agent.id,
    stepId: run.step.id, source: 'llm', capabilityId: request.name, providerCallId: request.id, callOrdinal: ordinal,
    arguments: request.arguments, effect: 'read_only', state: 'QUEUED' }))
  for (const [index, call] of calls.entries()) {
    store.startCall(project.id, call.id)
    const output = await registry.execute({ callId: call.id, capabilityId: call.capability_id, projectId: project.id, agentId: agent.id,
      workspaceId: store.defaultWorkspace(project.id).id, workspacePaths: [root], arguments: requests[index].arguments, signal: AbortSignal.timeout(5000) })
    assert.equal(JSON.stringify(output.content).includes('Follow the '), false)
    store.completeCall(project.id, call.id, 'success', output.content)
    store.yieldResults(project.id, agent.id, [call.id])
    if (index === 0) assert.equal(prepare(agent.id).some(message => message.metadata?.purpose === 'skill'), false)
  }
  const messages = prepare(agent.id)
  assert.deepEqual(messages.slice(-4).map(message => message.role), ['tool', 'tool', 'system', 'system'])
  assert.deepEqual(messages.slice(-2).map(message => message.metadata.capability_id), ['skill:z-first-load', 'skill:a-first-id'])
  assert.deepEqual(prepare(agent.id), messages)
  store.finishStep(project.id, run.step.id, 'success')
  const child = store.createSubagent(project.id, agent.id, { name: 'child', model: agent.model, modelReasoningEffort: 'none',
    policyPreset: 'Read', capabilities, loadedCapabilities: ['skill:z-first-load', 'skill:a-first-id'], forkContext: 'full' }).agent
  assert.equal(prepare(child.id).filter(message => message.metadata?.purpose === 'skill').length, 2)

  const initialized = create(['skill:z-first-load', 'skill:a-first-id'])
  assert.deepEqual(prepare(initialized.id).slice(-2).map(message => message.metadata.capability_id), ['skill:z-first-load', 'skill:a-first-id'])
  const managed = create([])
  store.replaceCapabilities(project.id, managed.id, capabilities, ['skill:z-first-load', 'skill:a-first-id'])
  assert.deepEqual(prepare(managed.id).slice(-2).map(message => message.metadata.capability_id), ['skill:z-first-load', 'skill:a-first-id'])
})
