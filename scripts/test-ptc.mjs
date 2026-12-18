import assert from 'node:assert/strict'
import console from 'node:console'
import { test } from 'node:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { parse } from 'jsonc-parser'
import { runLocalProgram } from '../src/runtime/ptc.ts'
import { LensError } from '../src/core/domain.ts'
import { openDatabase } from '../src/store/database.ts'
import { Store } from '../src/store/store.ts'
import { EventBus } from '../src/runtime/events.ts'
import { CapabilityRegistry } from '../src/runtime/capabilities.ts'
import { adapterTarget, capabilityManifest } from '../src/runtime/manifests.ts'
import { Scheduler } from '../src/runtime/scheduler.ts'
import { CallRuntime } from '../src/runtime/calls.ts'
import { ContextEngine } from '../src/runtime/context.ts'
import { AgentRuntime } from '../src/runtime/agent.ts'
import { KernelAdapter, kernelCapabilities } from '../src/runtime/kernel-capabilities.ts'
import { resolveProfile } from '../src/runtime/profile.ts'
import { AiModelGateway } from '../src/runtime/model.ts'
import { ArtifactStore } from '../src/runtime/artifacts.ts'
import { Buffer } from 'node:buffer'

const { AbortController, URL } = globalThis
const base = { language: 'javascript', capabilityIds: ['echo'], timeoutMs: 5000, maxToolCalls: 8, signal: new AbortController().signal, execute: async (_, args) => args }

test('Agent state survives worker replacement and keeps independent JSON snapshots', async () => {
  const state = new Map()
  const notices = []
  const run = program => runLocalProgram({ ...base, state, program, notify: value => notices.push(value) })
  await run('store("x",{n:1}); load("x").n++; notify("ready");')
  await assert.rejects(run('store("x",[NaN]);'), /JSON/)
  assert.deepEqual(await run('text(keys()); exit(load("x")); return false;'), { value: { n: 1 }, logs: ['["x"]'] })
  assert.deepEqual(notices, ['ready'])
  assert.deepEqual((await run('return [remove("x"),remove("x"),load("x")===undefined];')).value, [true,false,true])
})

test('JavaScript and TypeScript can await parallel tools and return only selected data', async () => {
  for (const language of ['javascript', 'typescript']) {
    const program = language === 'typescript'
      ? 'const n: number = 3; const data = await Promise.all([tools.echo({n}), tools.echo({n:4})]); console.log("done"); return data.map(x => x.n);'
      : 'const data = await Promise.all([tools.echo({n:3}), tools.echo({n:4})]); console.log("done"); return data.map(x => x.n);'
    assert.deepEqual(await runLocalProgram({ ...base, language, program }), { value: [3, 4], logs: ['done'] })
  }
})

test('interpreter has no host globals or module imports', async () => {
  assert.deepEqual((await runLocalProgram({ ...base, program: 'return [typeof process, typeof require, typeof fetch, typeof Buffer];' })).value, ['undefined', 'undefined', 'undefined', 'undefined'])
  await assert.rejects(runLocalProgram({ ...base, program: 'return await import("node:fs");' }))
  const result = await runLocalProgram({ ...base, program: 'return tools.echo.constructor("return typeof process")();' })
  assert.equal(result.value, 'undefined')
})

test('syntax errors and runaway sync/async execution terminate without blocking the host', async () => {
  await assert.rejects(runLocalProgram({ ...base, program: 'const = ;' }))
  for (const program of ['while(true) {}', 'while(true) { await Promise.resolve(); }', 'await new Promise(() => {});']) {
    const started = Date.now()
    await assert.rejects(runLocalProgram({ ...base, timeoutMs: 400, program }))
    assert.ok(Date.now() - started < 4000)
  }
})

test('call budget and host allowlist cannot be bypassed through raw bridge', async () => {
  await assert.rejects(runLocalProgram({ ...base, maxToolCalls: 1, program: 'await tools.echo({}); await tools.echo({});' }), { code: 'PTC_CALL_LIMIT' })
  assert.deepEqual((await runLocalProgram({ ...base, program: 'return [typeof __call, typeof __log];' })).value, ['undefined', 'undefined'])
  await assert.rejects(runLocalProgram({ ...base, capabilityIds: ['programmatic_tool_run'], program: 'await tools.programmatic_tool_run({});' }), { code: 'CAPABILITY_NOT_LOADED' })
})

test('large output and allocation fail explicitly rather than silently clip', async () => {
  await assert.rejects(runLocalProgram({ ...base, program: 'return "x".repeat(1100000);' }), /output exceeds/)
  await assert.rejects(runLocalProgram({ ...base, program: 'const a=[]; while(true) a.push(new Array(100000).fill(42));' }))
})

test('unawaited tools are rejected and cancellation reaches pending bridge calls', async () => {
  let aborted = false
  const execute = async (_, args, ordinal, signal) => {
    try { await delay(10000, undefined, { signal }) } catch { aborted = true; throw new Error('aborted') }
    return args
  }
  await assert.rejects(runLocalProgram({ ...base, execute, program: 'tools.echo({}); return 1;' }), { code: 'PTC_UNAWAITED_TOOLS' })
  assert.equal(aborted, true)
  const controller = new AbortController()
  const execution = runLocalProgram({ ...base, execute, signal: controller.signal, program: 'await tools.echo({});' })
  await delay(250)
  controller.abort(new Error('user cancelled'))
  await assert.rejects(execution, /user cancelled/)
})

async function fixture(t, program, policies = {}, timeoutMs = 3000, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'lens-ptc-'))
  const db = openDatabase(root, 'test.db')
  const events = new EventBus('test', { maxBufferedEvents: 100, maxBufferedBytes: 1000000 }, () => 0)
  const store = new Store(db, events)
  const project = store.createProject('test', [root])
  const task = store.createTask(project.id, 'test')
  const session = store.createSession(project.id, task.id, 'test')
  const config = parse(await readFile(new URL('../config/lens.example.jsonc', import.meta.url), 'utf8'))
  config.localPtc = { timeoutMs, maxToolCalls: 8, ...(options.nativeCapabilities === undefined ? {} : { nativeCapabilities: options.nativeCapabilities }) }
  const runtimeConfig = { current: { config, digest: 'test' } }
  const registry = new CapabilityRegistry(adapterTarget('node'), id => store.isSkillDisabled(project.id, id))
  const scheduler = new Scheduler({ instanceMax: 1, perStepMax: 1, perAdapterMax: 1 })
  const artifacts = new ArtifactStore(root, 'artifacts', store, 'filesystem')
  const calls = new CallRuntime(store, registry, scheduler, artifacts, events, options.authorize)
  const context = new ContextEngine(store, registry)
  const requests = []
  const profile = resolveProfile(config)
  const gateway = {
    resolve: () => ({ profile, contextWindowTokens: 100000, programmaticToolCallingSupported: false }),
    async *stream(request) {
      requests.push(request)
      await options.onRequest?.({ store, project, agent, request, requests })
      if (options.stream) { yield* options.stream({ request, requests }); return }
      assert.equal(request.programmaticToolCalling, undefined)
      assert.ok(request.tools.some(t => t.id === 'programmatic_tool_run'))
      if (requests.length === 1) {
        yield { type: 'tool', ordinal: 0, id: 'root', name: 'programmatic_tool_run', arguments: { program, language: 'typescript' } }
        if (options.trailingTool) yield { type: 'tool', ordinal: 1, id: 'after-root', name: 'system_echo', arguments: { value: 9 } }
      } else yield { type: 'text', text: 'finished' }
      yield { type: 'end', reason: 'stop' }
    }
  }
  const agents = new AgentRuntime(store, runtimeConfig, context, gateway, registry, calls, options.reviewer ?? {}, events, undefined, options.authorize)
  const kernel = new KernelAdapter(store, registry, runtimeConfig, () => {}, async () => ({}), async () => ({}), invocation => agents.executeProgram(invocation), artifacts, (project, id) => calls.cancel(project, id))
  for (const capability of kernelCapabilities(kernel)) registry.register(capability)
  const definition = { id: 'large', title: 'Large', description: 'Large data', adapterId: 'test', effect: 'read_only', loadMode: options.deferred ? 'deferred' : 'eager', outputLimitBytes: 1, inputSchema: { type: 'object', properties: {}, additionalProperties: false } }
  registry.register({ definition, manifest: capabilityManifest(definition), claims: () => [], adapter: { id: 'test', execute: async () => ({ content: options.smallResult ? 'ok' : '中'.repeat(20000), ...(options.image ? { artifacts: [{ name: 'pixel.png', mediaType: 'image/png', bytes: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jHn0AAAAASUVORK5CYII=', 'base64') }] } : {}) }) } })
  const slow = { ...definition, id: 'slow' }
  registry.register({ definition: slow, manifest: capabilityManifest(slow), claims: () => [], adapter: { id: 'test', execute: async invocation => { await delay(options.slowMs ?? 10000, undefined, { signal: invocation.signal }); return { content: 'late' } } } })
  const assignment = { ask_user: 'read_only', slow: 'read_only', programmatic_tool_run: 'full_access', system_echo: 'read_only', large: 'read_only', ...policies }
  if (options.nativeOnly) delete assignment.programmatic_tool_run
  const agent = store.createAgent(project.id, { taskId: task.id, sessionId: session.id, name: 'test', model: 'openai/gpt-5', modelReasoningEffort: 'none', policyPreset: 'Read', capabilities: assignment, loadedCapabilities: Object.keys(assignment).filter(id => !options.initiallyUnloaded?.includes(id)) })
  if (options.onStart) {
    const start = store.startCall.bind(store)
    t.mock.method(store, 'startCall', (...args) => {
      options.onStart(store.getCall(args[0], args[1]), { store, db, project, agent })
      return start(...args)
    })
  }
  t.after(async () => { await agents.close(); await calls.close(); scheduler.close(); await store.close(); await rm(root, { recursive: true, force: true }) })
  options.beforeRun?.({ store, project, agent, registry })
  store.enqueueMessage(project.id, agent.id, 'run local program', undefined, options.authorization === undefined ? undefined
    : { clientId: options.authorization.clientId, key: 'program', operation: 'message', digest: 'program', authorization: options.authorization })
  agents.wake(project.id, agent.id)
  for (let i = 0; i < 500 && store.getAgent(project.id, agent.id).state !== 'IDLE'; i++) {
    await options.tick?.({ db, store, project, agent, calls, agents })
    await delay(20)
  }
  assert.equal(store.getAgent(project.id, agent.id).state, 'IDLE')
  const rows = db.prepare('SELECT * FROM calls ORDER BY created_at, id').all()
  return { db, store, project, agent, rows, requests, agents, calls }
}

test('actual Agent loop runs local PTC at concurrency one and yields only root selection', async t => {
  const f = await fixture(t, 'const values = await Promise.all([tools.large({}), tools.system_echo({value:7})]); return [values[0].content.length, values[1].content.value];')
  assert.equal(f.requests.length, 2)
  const root = f.rows.find(c => c.source === 'llm')
  assert.equal(root.outcome, 'success')
  const children = f.rows.filter(c => c.source === 'program')
  assert.equal(children.length, 2)
  assert.ok(children.every(c => c.parent_call_id === root.id && c.outcome === 'success'))
  const raw = f.store.getCall(f.project.id, children.find(c => c.capability_id === 'large').id).result
  assert.equal(raw.content.length, 20000)
  assert.equal(raw.truncated, false)
  const refs = f.store.resultDocument(f.project.id, raw.id).artifact_ids
  assert.equal(refs.length, 1)
  const body = await f.calls.artifacts.read(f.store.getArtifact(f.project.id, refs[0]))
  assert.equal(body.length, 60000)
  assert.equal(body.toString(), raw.content)
  assert.ok(!JSON.stringify(f.requests[1].messages).includes(refs[0]))
  const result = JSON.parse(f.requests[1].messages.find(m => m.role === 'tool').content)
  assert.deepEqual(result.content.value, [20000, 7])
  assert.equal(f.requests[1].messages.filter(m => m.role === 'tool').length, 1)
})

test('read-only programs no longer need full host access', async t => {
  const f = await fixture(t, 'return await tools.system_echo({value:7});', {}, 3000, {
    authorization: { clientId: 'operator', authEpoch: 1, policyRevision: 1, projectIds: ['*'], permissions: ['run.start', 'project.read'] },
    authorize(authority, permission) {
      if (!authority.permissions.includes(permission)) throw new LensError('PERMISSION_DENIED', 403, 'Denied.', { permission })
      return authority
    }
  })
  assert.equal(f.rows.length, 2)
  assert.ok(f.rows.every(row => row.outcome === 'success'))
})

test('PTC child Calls retain the narrowed parent invocation ceiling after a regrant', async t => {
  const original = { clientId: 'client-a', authEpoch: 1, policyRevision: 1,
    permissions: ['run.start', 'project.read', 'host.full_access', 'file.write'], projectIds: ['*'] }
  const narrowed = original.permissions.filter(permission => permission !== 'file.write')
  let permissions = original.permissions
  const f = await fixture(t, 'return await tools.system_echo({value:7});', {}, 3000, {
    authorization: original,
    authorize(authority, permission) {
      const effective = { ...authority, permissions: authority.permissions.filter(value => permissions.includes(value)) }
      if (!effective.permissions.includes(permission)) throw Object.assign(new Error('denied'), { code: 'PERMISSION_DENIED' })
      return effective
    },
    onRequest({ requests }) { if (requests.length === 1) permissions = narrowed },
    onStart(call) { if (call.source === 'program') permissions = original.permissions }
  })
  const child = f.rows.find(call => call.source === 'program')
  assert.ok(child)
  assert.equal(child.outcome, 'success')
  assert.deepEqual(f.store.callAuthority(f.project.id, child.id).permissions, narrowed)
})

test('PTC nested parallel calls finish while the parent runs and later top-level calls wait', async t => {
  let childrenStarted = 0
  const f = await fixture(t, 'const values = await Promise.all([tools.system_echo({value:7}), tools.large({})]); return [values[0].content.value, values[1].content.length];', {}, 3000, {
    trailingTool: true,
    onStart(call, { db }) {
      if (call.source !== 'program') return
      childrenStarted++
      assert.equal(db.prepare('SELECT state FROM calls WHERE id = ?').get(call.parent_call_id).state, 'RUNNING')
      assert.equal(db.prepare("SELECT state FROM calls WHERE provider_call_id = 'after-root'").get().state, 'QUEUED')
    }
  })
  assert.equal(childrenStarted, 2)
  assert.equal(f.rows.length, 4)
  assert.ok(f.rows.every(call => call.outcome === 'success'), JSON.stringify(f.rows.map(call => ({
    source: call.source, capability: call.capability_id, outcome: call.outcome,
    error: f.store.getCall(f.project.id, call.id).result?.error_code
  }))))
  assert.equal(f.requests[1].messages.filter(message => message.role === 'tool').length, 2)
})

test('PTC explicitly selects child images for the next model request', async t => {
  const f = await fixture(t, 'image((await tools.large({})).artifact_ids[0]); return "selected text";', {}, 3000, { image: true })
  assert.equal(f.rows.find(c => c.source === 'llm').outcome, 'success')
  const result = f.requests[1].messages.find(m => m.role === 'tool')
  assert.equal(JSON.parse(result.content).content.value, 'selected text')
  assert.equal(result.images.length, 1)
  assert.deepEqual(Object.keys(result.images[0]).sort(), ['artifactId', 'projectId'])
  assert.equal(f.store.getArtifact(f.project.id, result.images[0].artifactId).media_type, 'image/png')
  const child = f.rows.find(c => c.source === 'program')
  const ids = f.store.resultDocument(f.project.id, f.store.getCall(f.project.id, child.id).result.id).artifact_ids
  assert.deepEqual(ids.map(id => f.store.getArtifact(f.project.id, id).media_type), ['image/png', 'text/plain; charset=utf-8'])
  assert.equal(f.store.listArtifacts(f.project.id, { limit: 100 }).items.length, 2)
})

test('nested policy approval, rejection, automatic review and user input use normal Call lifecycle', async t => {
  for (const scenario of ['approve', 'reject', 'review-pass', 'review-fail', 'answer', 'cancel']) {
    let reviews = 0
    let handled = false
    const interactive = scenario === 'answer'
    const f = await fixture(t, interactive
      ? 'return await tools.ask_user({question:"Choose", options:[], allow_freeform:true});'
      : 'return [await tools.system_echo({value:42}), await tools.large({unexpected:1})];',
    { system_echo: scenario.startsWith('review') ? 'auto_approve' : 'ask' }, 500, {
      reviewer: { async review(goal, call) { reviews++; assert.ok(goal); assert.equal(call.source, 'program'); return { status: 'reviewed', risk_level: 'low', user_authorization: 'high', outcome: scenario === 'review-pass' ? 'allow' : 'deny', rationale: 'Test assessment.' } } },
      async tick({ db, store, project, agent, calls }) {
        const row = db.prepare("SELECT id, parent_call_id FROM calls WHERE source = 'program' AND state = 'WAITING' AND wait_reason = 'user_input'").get()
        if (!row || handled) return
        handled = true
        await delay(700)
        const call = store.getCall(project.id, row.id)
        assert.equal(call.state, 'WAITING')
        const run = store.listRuns(project.id, agent.id, { limit: 1 }).items[0]
        assert.equal(run.status, 'WAITING')
        assert.equal(run.phase, 'WAITING_USER')
        assert.equal(store.getSession(project.id, agent.session_id).status, 'waiting')
        if (scenario === 'cancel') { calls.cancel(project.id, row.parent_call_id); return }
        if (interactive) store.answerCall(project.id, row.id, call.revision, 'hello')
        else store.decideCall(project.id, row.id, scenario === 'reject' ? 'reject' : 'approve')
        assert.equal(store.getRun(project.id, run.id).status, 'RUNNING')
        if (store.getCall(project.id, row.id).state === 'QUEUED') calls.dispatch(project.id, row.id)
      }
    })
    if (scenario === 'cancel') {
      assert.ok(f.rows.every(c => c.state === 'TERMINAL' && c.outcome === 'cancelled'))
      continue
    }
    assert.equal(reviews, scenario.startsWith('review') ? 1 : 0)
    assert.equal(f.rows.find(c => c.source === 'llm').outcome, 'success', scenario)
    const result = JSON.parse(f.requests[1].messages.find(m => m.role === 'tool').content).content.value
    if (interactive) assert.equal(result.content.answer, 'hello')
    else {
      assert.equal(result[0].outcome, scenario === 'reject' ? 'cancelled' : 'success')
      if (scenario === 'reject') assert.equal(result[0].error_code, 'CALL_REJECTED')
      else assert.equal(result[0].content.value, 42)
      assert.equal(result[1].error_code, 'CAPABILITY_ARGUMENT_INVALID')
    }
  }
})

test('AgentRuntime PTC approval wait performs no idle SQL queries and resumes on approval', async t => {
  let measured = false
  const f = await fixture(t, 'return await tools.system_echo({value:42});', { system_echo: 'ask' }, 3000, {
    async tick({ db, store, project, calls }) {
      const child = db.prepare("SELECT id FROM calls WHERE source = 'program' AND state = 'WAITING'").get()
      if (!child || measured) return
      measured = true
      let queries = 0
      const prepare = db.prepare.bind(db)
      const spy = t.mock.method(db, 'prepare', sql => {
        const statement = prepare(sql)
        if (/^\s*(SELECT|WITH)\b/i.test(sql)) {
          for (const method of ['get', 'all']) {
            const execute = statement[method].bind(statement)
            statement[method] = (...args) => { queries++; return execute(...args) }
          }
        }
        return statement
      })
      await delay(300)
      spy.mock.restore()
      t.diagnostic(`AgentRuntime PTC + root CallRuntime: idle 300ms SELECTs=${queries}`)
      assert.equal(queries, 0)
      store.decideCall(project.id, child.id, 'approve')
      calls.dispatch(project.id, child.id)
    }
  })
  assert.equal(measured, true)
  assert.equal(f.rows.find(call => call.source === 'llm').outcome, 'success')
  assert.equal(f.rows.find(call => call.source === 'program').outcome, 'success')
})

test('nested effect denial still follows the assigned policy', async t => {
  const f = await fixture(t, 'return await tools.todo_update({items:[]});', { todo_update: 'read_only' })
  const result = JSON.parse(f.requests[1].messages.find(m => m.role === 'tool').content).content.value
  assert.equal(result.error_code, 'POLICY_DENIED')
  assert.equal(result.outcome, 'failed')
})

test('PTC excludes approval and ordinary tool waits from its computation budget', async t => {
  let approved = false
  const f = await fixture(t, 'await tools.system_echo({}, {timeout_ms:100}); return await tools.slow({}, {timeout_ms:-2});', { system_echo: 'ask' }, 500, {
    slowMs: 750,
    async tick({ db, store, project, calls }) {
      const child = db.prepare("SELECT id FROM calls WHERE source = 'program' AND state = 'WAITING'").get()
      if (!child || approved) return
      approved = true
      await delay(700)
      assert.equal(store.getCall(project.id, child.id).state, 'WAITING')
      assert.equal(store.getCall(project.id, child.id).delivery, 'foreground')
      store.decideCall(project.id, child.id, 'approve')
      calls.dispatch(project.id, child.id)
    }
  })
  assert.equal(approved, true)
  const root = f.rows.find(call => call.source === 'llm')
  assert.equal(f.store.getCall(f.project.id, root.id).result.content.value.content, 'late')
  assert.equal(f.rows.find(call => call.capability_id === 'slow').outcome, 'success')
})

test('program failures remain visible in the model result', async t => {
  const f = await fixture(t, 'throw new Error("script failed");')
  const root = f.rows.find(c => c.source === 'llm')
  assert.equal(root.outcome, 'failed')
  assert.ok(f.requests[1].messages.find(m => m.role === 'tool').content.includes('script failed'))
})


test('deadline cancels running and queued children and exposes timeout', async t => {
  const f = await fixture(t, 'tools.slow({}); tools.slow({}); while (true) {}', {}, 500)
  const root = f.rows.find(c => c.source === 'llm')
  assert.equal(f.store.getCall(f.project.id, root.id).result.error_code, 'PTC_TIMEOUT')
  const children = f.rows.filter(c => c.source === 'program')
  assert.equal(children.length, 2)
  assert.ok(children.every(c => c.state === 'TERMINAL' && c.outcome === 'cancelled'))
})

test('TypeScript enum syntax transforms and executions do not share globals', async () => {
  assert.equal((await runLocalProgram({ ...base, language: 'typescript', program: 'enum Mode { First, Second }; return Mode.Second;' })).value, 1)
  await runLocalProgram({ ...base, program: 'globalThis.privateValue = 123;' })
  assert.equal((await runLocalProgram({ ...base, program: 'return typeof privateValue;' })).value, 'undefined')
})

test('all configured Provider adapters send PTC as an ordinary function tool', async t => {
  t.mock.method(console, 'error', () => {})
  let body
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    body = JSON.parse(chunks.join(''))
    response.writeHead(400, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ error: { message: 'fixture stops after capturing request', type: 'invalid_request_error' } }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  for (const adapter of ['@ai-sdk/openai', '@ai-sdk/anthropic', '@ai-sdk/openai-compatible']) {
    body = undefined
    const config = parse(await readFile(new URL('../config/lens.example.jsonc', import.meta.url), 'utf8'))
    config.providers.openai.adapter = adapter
    config.providers.openai.options = { apiKey: 'fixture', baseURL: `http://127.0.0.1:${server.address().port}/v1` }
    config.providers.openai.models['gpt-5'].programmaticToolCallingSupported = false
    const gateway = new AiModelGateway({ current: { config } }, adapterTarget('node'))
    await assert.rejects(async () => {
      for await (const event of gateway.stream({ model: 'openai/gpt-5', messages: [{ role: 'user', content: 'test' }], tools: [{ id: 'programmatic_tool_run', description: 'Local code', inputSchema: { type: 'object', properties: { program: { type: 'string' } }, required: ['program'] } }], reasoningEffort: null, maxOutputTokens: 100, signal: new AbortController().signal })) void event
    })
    assert.ok(body, adapter)
    assert.ok(body.tools.some(tool => (tool.name ?? tool.function?.name) === 'programmatic_tool_run'), adapter)
    assert.ok(body.tools.every(tool => tool.type === undefined || tool.type === 'function'), adapter)
    assert.ok(!JSON.stringify(body).includes('allowed_callers'), adapter)
  }
})


test('assigned view_image is native and callable through PTC with one schema', async t => {
  const f = await fixture(t, 'return (await tools.view_image({path:"pixel.png"})).content;', { view_image: 'read_only' }, 3000, {
    nativeCapabilities: [],
    beforeRun({ registry }) {
      const definition = { id: 'view_image', title: 'Image', description: 'View image', adapterId: 'fixture',
        effect: 'read_only', loadMode: 'eager', outputLimitBytes: 1024, inputSchema: { type: 'object', properties: { path: { type: 'string' } } } }
      registry.register({ definition, manifest: capabilityManifest(definition), claims: () => [], adapter: {
        id: 'fixture', execute: async invocation => ({ content: invocation.arguments })
      } })
    }
  })
  const tools = f.requests[0].tools
  assert.equal(tools.filter(tool => tool.id === 'view_image').length, 1)
  assert.ok(!tools.find(tool => tool.id === 'programmatic_tool_run').description.includes('"view_image"(args:'))
  assert.equal(f.rows.find(row => row.source === 'program' && row.capability_id === 'view_image').outcome, 'success')
})

test('PTC-only exposure hides schemas but keeps frozen nested capability access and policy', async t => {
  let approved = false
  const f = await fixture(t, 'return await tools.system_echo({value:17});', { system_echo: 'ask' }, 3000, {
    nativeCapabilities: [],
    tick({ store, project, db, calls }) {
      const call = db.prepare("SELECT id FROM calls WHERE source = 'program' AND state = 'WAITING'").get()
      if (call) { approved = true; store.decideCall(project.id, call.id, 'approve'); calls.dispatch(project.id, call.id) }
    }
  })
  assert.equal(approved, true)
  assert.ok(f.requests.every(request => request.tools.length === 1 && request.tools[0].id === 'programmatic_tool_run'))
  assert.equal(f.rows.find(c => c.source === 'program').outcome, 'success')
})


test('a Skill disabled after the PTC attempt freezes cannot be loaded by its nested Call', async t => {
  let executions = 0
  const f = await fixture(t, 'return await tools.skill({name:"fixture"});', { skill: 'read_only', 'skill:fixture': 'read_only' }, 3000, {
    nativeCapabilities: [],
    beforeRun({ registry }) {
      const definition = { id: 'skill:fixture', title: 'Fixture', description: 'Fixture skill', adapterId: 'fixture', kind: 'skill',
        effect: 'read_only', loadMode: 'deferred', outputLimitBytes: 1024, inputSchema: { type: 'object', properties: {} } }
      registry.register({ definition, manifest: capabilityManifest(definition), claims: () => [], adapter: {
        id: 'fixture', execute: async () => { executions++; return { content: {} } }
      } })
    },
    onRequest({ store, project, requests }) {
      if (requests.length === 1) store.replaceDisabledSkills(project.id, store.getProject(project.id).revision, ['skill:fixture'])
    }
  })
  const child = f.rows.find(call => call.source === 'program' && call.capability_id === 'skill')
  assert.equal(child?.outcome, 'failed')
  assert.equal(f.store.getCall(f.project.id, child.id).result.error_code, 'SKILL_DISABLED')
  assert.equal(executions, 0)
})

test('loading a PTC capability affects the next frozen execution set with an appended declaration', async t => {
  const f = await fixture(t, 'return await tools.system_echo({value:17});', {}, 3000, {
    nativeCapabilities: [], initiallyUnloaded: ['large'],
    onRequest({ store, project, agent, requests }) {
      if (requests.length === 1) store.loadCapabilities(project.id, agent.id, { large: 'read_only' })
    }
  })
  assert.doesNotMatch(f.requests[0].tools[0].description, /"large"/)
  assert.match(f.requests[1].tools[0].description, /"large"/)
  const attempts = f.store.listAttempts(f.project.id, 'agent_id', f.agent.id, { limit: 10 }).items.map(a => f.store.getAttempt(f.project.id, a.id)).reverse()
  assert.ok(!attempts[0].capabilities.some(c => c.capability_id === 'large'))
  assert.ok(attempts[1].capabilities.some(c => c.capability_id === 'large'))
  assert.notEqual(attempts[0].preparation.cache_plan.toolsDigest, attempts[1].preparation.cache_plan.toolsDigest)
})

for (const mode of ['operator', 'read-only', 'fixed', 'full']) test(`direct file tool disclosure with PTC: ${mode}`, async t => {
  const writes = []
  const permissions = ['run.start', 'project.read', ...(mode === 'read-only' ? [] : ['file.write']), ...(mode === 'full' ? ['host.full_access'] : [])]
  const f = await fixture(t, '', { capability_load: 'read_only', edit_file: 'workspace_write', patch_file: 'workspace_write' }, 3000, {
    authorization: { clientId: 'client', authEpoch: 1, policyRevision: 1, projectIds: ['*'], permissions },
    authorize(authority, permission) {
      if (!authority.permissions.includes(permission)) throw new LensError('PERMISSION_DENIED', 403, 'Denied.', { permission })
      return authority
    },
    ...(mode === 'fixed' ? { nativeCapabilities: ['capability_load'] } : {}),
    initiallyUnloaded: ['edit_file', 'patch_file'],
    beforeRun({ registry }) {
      for (const id of ['edit_file', 'patch_file']) {
        const definition = { id, title: id, description: id, adapterId: 'executor', effect: 'workspace_write',
          loadMode: 'deferred', outputLimitBytes: 1024, inputSchema: { type: 'object' } }
        registry.register({ definition, manifest: capabilityManifest(definition), claims: () => [],
          adapter: { id: 'executor', execute: async () => { writes.push(id); return { content: 'done' } } } })
      }
    },
    async *stream({ requests }) {
      const step = [['edit_file', {}], ['capability_load', { capability_ids: ['edit_file'] }], ['edit_file', {}]][requests.length - 1]
      if (step) yield { type: 'tool', ordinal: 0, id: `call-${requests.length}`, name: step[0], arguments: step[1] }
      else yield { type: 'text', text: 'finished' }
      yield { type: 'end', reason: step ? 'tool-calls' : 'stop' }
    }
  })
  assert.equal(f.requests.length, 4)
  for (const request of f.requests) {
    const tools = request.tools.map(tool => tool.id)
    assert.equal(tools.includes('edit_file'), mode === 'operator')
    assert.equal(tools.includes('patch_file'), mode === 'operator')
  }
  assert.equal(f.rows.find(row => row.provider_call_id === 'call-1').outcome, 'failed')
  assert.deepEqual(writes, mode === 'operator' ? ['edit_file'] : [])
})

test('automatic discovery keeps native tools stable in default PTC, fixed native and native-only modes', async t => {
  for (const mode of ['ptc', 'fixed', 'native']) {
    await t.test(mode, async t => {
      const steps = [
        ['capability_load', { capability_ids: ['large'] }],
        mode === 'ptc' ? ['programmatic_tool_run', { program: 'return await tools.large({});' }] : ['large', {}]
      ]
      const f = await fixture(t, '', { capability_load: 'read_only' }, 3000, {
        deferred: true, smallResult: true, initiallyUnloaded: ['large'], nativeOnly: mode === 'native',
        ...(mode === 'fixed' ? { nativeCapabilities: ['capability_load', 'large'] } : {}),
        async *stream({ requests }) {
          const step = steps[requests.length - 1]
          if (step) yield { type: 'tool', ordinal: 0, id: `call-${requests.length}`, name: step[0], arguments: step[1] }
          else yield { type: 'text', text: 'finished' }
          yield { type: 'end', reason: step ? 'tool-calls' : 'stop' }
        }
      })
      assert.equal(f.requests.length, 3)
      assert.equal(f.requests[0].tools.some(tool => tool.id === 'large'), mode !== 'ptc')
      if (mode !== 'ptc') for (const request of f.requests.slice(1)) assert.deepEqual(request.tools, f.requests[0].tools)
      const attempts = f.store.listAttempts(f.project.id, 'agent_id', f.agent.id, { limit: 10 }).items.map(a => f.store.getAttempt(f.project.id, a.id)).reverse()
      assert.ok(!attempts[0].capabilities.some(tool => tool.capability_id === 'large'))
      assert.ok(attempts[1].capabilities.some(tool => tool.capability_id === 'large'))
      if (mode !== 'ptc') assert.ok(attempts.every(attempt => attempt.preparation.cache_plan.toolsDigest === attempts[0].preparation.cache_plan.toolsDigest))
      assert.equal(f.rows.find(call => call.capability_id === 'large').outcome, 'success')
    })
  }
})

test('fixed native disclosure does not authorize unloaded tools or expand when the PTC bridge loads', async t => {
  const steps = [
    ['large', {}],
    ['capability_load', { capability_ids: ['programmatic_tool_run'] }],
    ['capability_load', { capability_ids: ['large'] }],
    ['programmatic_tool_run', { program: 'return await tools.large({});' }]
  ]
  const f = await fixture(t, '', { capability_load: 'read_only' }, 3000, {
    nativeCapabilities: ['capability_load', 'large'], deferred: true, smallResult: true,
    initiallyUnloaded: ['large', 'programmatic_tool_run'],
    async *stream({ requests }) {
      const step = steps[requests.length - 1]
      if (step) yield { type: 'tool', ordinal: 0, id: `call-${requests.length}`, name: step[0], arguments: step[1] }
      else yield { type: 'text', text: 'finished' }
      yield { type: 'end', reason: step ? 'tool-calls' : 'stop' }
    }
  })
  assert.equal(f.requests.length, 5)
  assert.deepEqual(f.requests[0].tools.map(tool => tool.id), ['capability_load', 'large', 'programmatic_tool_run'])
  for (const request of f.requests.slice(1)) assert.deepEqual(request.tools, f.requests[0].tools)
  const calls = f.rows.filter(call => call.capability_id === 'large')
  assert.equal(calls.length, 2)
  assert.equal(f.store.getCall(f.project.id, calls[0].id).result.error_code, 'CAPABILITY_NOT_LOADED')
  assert.equal(calls[1].outcome, 'success')
})


test('LLM and nested PTC Calls resolve the Project default after Agent creation', async t => {
  let inherited
  const f = await fixture(t, 'return await tools.system_echo({value:7});', {}, 3000, {
    beforeRun: ({ store, project }) => {
      inherited = store.createWorkspace(project.id, 'new default', [tmpdir()], true)
    }
  })
  assert.ok(f.rows.some(call => call.source === 'llm'))
  assert.ok(f.rows.some(call => call.source === 'program'))
  assert.ok(f.rows.every(call => call.workspace_id === inherited.id && call.outcome === 'success'))
})

for (const nested of [false, true]) test('terminal background receipts identify the terminal, nested=' + nested, async t => {
  const gate = Promise.withResolvers()
  const f = await fixture(t, '', { terminal_command_run: 'full_access' }, 3000, {
    beforeRun({ registry }) {
      const definition = { id: 'terminal_command_run', title: 'Shell', description: 'Shell', adapterId: 'test',
        effect: 'full', loadMode: 'eager', outputLimitBytes: 1024, inputSchema: { type: 'object' } }
      registry.register({ definition, manifest: capabilityManifest(definition), claims: () => [],
        adapter: { id: 'test', execute: () => gate.promise } })
    },
    async *stream({ requests }) {
      if (requests.length === 1) yield { type: 'tool', ordinal: 0, id: 'launch',
        name: nested ? 'programmatic_tool_run' : 'terminal_command_run',
        arguments: nested ? { program: 'return await tools.terminal_command_run({command:"pwd"}, {timeout_ms:0})' }
          : { command: 'pwd', timeout_ms: 5 } }
      else yield { type: 'text', text: 'done' }
      yield { type: 'end', reason: requests.length === 1 ? 'tool-calls' : 'stop' }
    }
  })
  gate.resolve({ content: 'done' })
  const result = JSON.parse(f.requests[1].messages.find(m => m.role === 'tool').content)
  const receipt = nested ? result.content.value : result
  assert.equal(receipt.background, true)
  assert.equal(receipt.call_id, f.rows.find(row => row.capability_id === 'terminal_command_run').id)
  assert.match(receipt.terminal_id, /^terminal_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u)
})

for (const nested of [false, true]) test('background receipt survives Run completion, nested=' + nested, async t => {
  const f = await fixture(t, '', {}, 3000, {
    slowMs: 500,
    async *stream({ requests }) {
      if (requests.length === 1) yield { type: 'tool', ordinal: 0, id: 'async', name: nested ? 'programmatic_tool_run' : 'slow',
        arguments: nested ? { program: 'return await tools.slow({}, {timeout_ms:0});' } : { timeout_ms: 10 } }
      else yield { type: 'text', text: 'finished' }
      yield { type: 'end', reason: requests.length === 1 ? 'tool-calls' : 'stop' }
    }
  })
  const slow = f.rows.find(row => row.capability_id === 'slow')
  assert.equal(slow.delivery, 'background')
  assert.equal(slow.state, 'RUNNING')
  assert.ok(f.requests[1].messages.some(m => m.role === 'tool' && m.content.includes(slow.id)))
  await f.calls.waitAll(f.project.id, [slow.id], globalThis.AbortSignal.timeout(2000))
  assert.equal(f.store.getCall(f.project.id, slow.id).outcome, 'success')
  assert.equal(f.store.getAgent(f.project.id, f.agent.id).state, 'IDLE')
  assert.equal(f.requests.length, 2)
  const event = JSON.parse(f.store.contextSource(f.project.id, f.agent.id).items.at(-1).content).tool_events[0]
  assert.equal(event.call_id, slow.id)
  assert.equal(event.content, 'late')
  f.store.enqueueMessage(f.project.id, f.agent.id, 'next')
  f.agents.wake(f.project.id, f.agent.id)
  for (let i = 0; i < 100 && f.requests.length < 3; i++) await delay(20)
  assert.equal(f.requests[2]?.messages.filter(m => m.content.includes('tool_events') && m.content.includes('late')).length, 1)
})

test('native wait_tools expires in the foreground while both target Calls remain active', async t => {
  let ids
  const f = await fixture(t, '', { wait_tools: 'read_only' }, 3000, {
    beforeRun({ store, project, agent }) {
      ids = [1, 2].map(() => store.createCall(project.id, { agentId: agent.id, workspaceId: store.defaultWorkspace(project.id).id,
        source: 'user', capabilityId: 'system_echo', arguments: {}, state: 'QUEUED', effect: 'read_only' }).id)
    },
    async *stream({ requests }) {
      if (requests.length === 1) yield { type: 'tool', ordinal: 0, id: 'wait', name: 'wait_tools',
        arguments: { call_ids: ids, mode: 'all', timeout_ms: 5 } }
      else yield { type: 'text', text: 'done' }
      yield { type: 'end', reason: requests.length === 1 ? 'tool-calls' : 'stop' }
    }
  })
  const schema = f.requests[0].tools.find(tool => tool.id === 'wait_tools').inputSchema
  assert.deepEqual(Object.keys(schema.properties).sort(), ['call_ids', 'mode', 'timeout_ms'])
  const returned = JSON.parse(f.requests[1].messages.find(m => m.role === 'tool').content)
  assert.equal(returned.call_id, undefined)
  assert.equal(returned.content.timed_out, true)
  assert.deepEqual(returned.content.calls.map(c => c.call_id), ids)
  assert.ok(ids.every(id => f.store.getCall(f.project.id, id).state === 'QUEUED'))
  const waiting = f.rows.find(row => row.capability_id === 'wait_tools')
  assert.equal(waiting.state, 'TERMINAL')
  assert.notEqual(waiting.delivery, 'background')
})

test('nested wait, result reuse and batch cancellation at concurrency one', async t => {
  const f = await fixture(t, `
    const {call_id} = await tools.slow({}, {timeout_ms:0})
    const wait = await tools.wait_tools({call_ids:[call_id],timeout_ms:5})
    await tools.cancel_tool({call_ids:[call_id]})
    const result = await tools.get_tool_result({call_id})
    return [wait.content.timed_out, result.content.outcome]
  `, {wait_tools:'read_only',cancel_tool:'read_only',get_tool_result:'read_only'})
  assert.deepEqual(f.store.getCall(f.project.id, f.rows.find(r => r.source === 'llm').id).result.content.value, [true,'cancelled'])
})

for (const kill of [false, true]) test('Run interrupt respects background choice ' + kill, async t => {
  let stopped = false
  const f = await fixture(t, '', {}, 3000, {
    slowMs: 500,
    async *stream({ requests }) {
      yield { type: 'tool', ordinal: 0, id: 'call-' + requests.length, name: requests.length === 1 ? 'slow' : 'ask_user',
        arguments: requests.length === 1 ? { timeout_ms: 0 } : { question: 'continue?' } }
      yield { type: 'end', reason: 'tool-calls' }
    },
    tick({ db, project, agents, agent }) {
      if (!stopped && db.prepare("SELECT 1 FROM calls WHERE capability_id='ask_user' AND state!='TERMINAL'").get()) {
        stopped = true
        agents.cancel(project.id, agent.id, kill)
      }
    }
  })
  assert.ok(stopped)
  const slow = f.rows.find(row => row.capability_id === 'slow')
  await f.calls.waitAll(f.project.id, [slow.id], globalThis.AbortSignal.timeout(2000))
  assert.equal(f.store.getCall(f.project.id, slow.id).outcome, kill ? 'cancelled' : 'success')
  assert.equal(f.store.getAgent(f.project.id, f.agent.id).state, 'IDLE')
  assert.ok(f.store.contextSource(f.project.id, f.agent.id).items.some(item => item.content.includes('interrupted_by')))
})

test('background PTC child waits for automatic approval after the program exits', async t => {
  const gate = Promise.withResolvers()
  const f = await fixture(t, 'return await tools.system_echo({value:1}, {timeout_ms:0})',
    { system_echo: 'auto_approve' }, 3000, { reviewer: { review: () => gate.promise } })
  const child = f.rows.find(row => row.source === 'program')
  assert.equal(child.state, 'WAITING')
  assert.equal(child.delivery, 'background')
  gate.resolve({ status: 'reviewed', risk_level: 'low', user_authorization: 'high', outcome: 'allow', rationale: 'Allowed' })
  await f.calls.waitAll(f.project.id, [child.id], globalThis.AbortSignal.timeout(2000))
  assert.equal(f.store.getCall(f.project.id, child.id).outcome, 'success')
})

test('native extension timeout stays distinct from model wait options', async t => {
  const f = await fixture(t, '', { timed: 'read_only' }, 3000, {
    beforeRun({ registry }) {
      const definition = { id: 'timed', title: 'Timed', description: 'Extension', adapterId: 'test', effect: 'read_only',
        loadMode: 'eager', outputLimitBytes: 1024, inputSchema: { type: 'object', required: ['timeout_ms'],
          properties: { timeout_ms: { type: 'integer' } }, additionalProperties: false } }
      registry.register({ definition, manifest: capabilityManifest(definition), claims: () => [],
        adapter: { id: 'test', execute: async invocation => ({ content: invocation.arguments }) } })
    },
    async *stream({ requests }) {
      if (requests.length === 1) yield { type: 'tool', ordinal: 0, id: 'timed', name: 'timed',
        arguments: { timeout_ms: -1, arguments: { timeout_ms: 17 } } }
      else yield { type: 'text', text: 'done' }
      yield { type: 'end', reason: requests.length === 1 ? 'tool-calls' : 'stop' }
    }
  })
  assert.deepEqual(f.store.getCall(f.project.id, f.rows[0].id).result.content, { timeout_ms: 17 })
  assert.deepEqual(f.requests[0].tools.find(tool => tool.id === 'timed').inputSchema.required, ['arguments'])
})

test('PTC resumes the watchdog after waiting for all external responses', async () => {
  await assert.rejects(runLocalProgram({ ...base, timeoutMs: 500,
    program: 'await Promise.all([tools.echo(), tools.echo()]); await new Promise(() => {})',
    execute: async () => { await delay(700); return {} }
  }), { code: 'PTC_TIMEOUT' })
})

test('exit terminates the Worker outside catch and finally without further side effects', async () => {
  const state = new Map()
  let calls = 0
  const result = await runLocalProgram({ ...base, state, execute: async () => { calls++; return null },
    program: `text('before'); image('selected')
      try { exit('stop') } catch { store('caught',1) } finally { store('finally',1) }
      await tools.echo()
      return "continued"` })
  assert.deepEqual(result, { value: 'stop', logs: ['before'], images: ['selected'] })
  assert.equal(state.size, 0)
  assert.equal(calls, 0)
})

test('sleep blocks the PTC worker within its execution budget', async () => {
  const result = await runLocalProgram({ ...base, program: 'const start = Date.now(); sleep(30); return Date.now() - start;' })
  assert.ok(result.value >= 25)
  await assert.rejects(runLocalProgram({ ...base, timeoutMs: 500, program: 'sleep(60000)' }), { code: 'PTC_TIMEOUT' })
})
