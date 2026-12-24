import { Buffer } from 'node:buffer'
import assert from 'node:assert/strict'
import { backgroundReceipt } from '../src/core/call-receipt.ts'
import { test } from 'node:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import * as grpc from '@grpc/grpc-js'
import * as protoLoader from '@grpc/proto-loader'
import { ExecutorClient, ExecutorCallError } from '../src/adapters/executor.ts'
import { authorityAllows } from '../src/contracts/authorization.ts'

const run = promisify(execFile)
const { URL, AbortController } = globalThis

async function fixture(t, mode) {
  const root = await mkdtemp(join(tmpdir(), 'lens-grant-retry-'))
  const counter = join(root, 'effects.txt')
  const definition = protoLoader.loadSync(fileURLToPath(new URL('../proto/executor.proto', import.meta.url)), { keepCase: true, longs: Number, defaults: true })
  const loaded = grpc.loadPackageDefinition(definition)
  const server = new grpc.Server()
  const observed = { requests: [], executions: 0, installations: 0, grants: [] }
  const handler = (name, callback) => (call, reply) => { observed.requests.push(name); callback(call, reply) }
  server.addService(loaded.lens.executor.v1.Executor.service, {
    identity: handler('identity', (_call, reply) => reply(null, { executor_boot_id: 'fixture-boot' })),
    pairStatus: handler('pairStatus', (_call, reply) => reply(null, { status: 'active' })),
    health: handler('health', (_call, reply) => reply(null, { status: 'ok' })),
    revokeScope: handler('revokeScope', (call, reply) => reply(null, { scope_epoch: call.request.scope_epoch, executor_boot_id: 'fixture-boot' })),
    installGrant: handler('installGrant', (call, reply) => {
      observed.grants.push(call.request)
      reply(null, { grant_id: `grant-${++observed.installations}`, executor_boot_id: 'fixture-boot', ttl_ms: call.request.ttl_ms })
    }),
    listTerminals: handler('listTerminals', (call, reply) => {
      reply(null, { terminals: [{ terminal_id: 'terminal_550e8400-e29b-41d4-a716-446655440000', launch_call_id: 'original', command: 'echo hello',
        running: true, unread_bytes: 17, unread_offset: 0, output_limit_bytes: 1073741824 }] })
    }),
    runCommand: handler('runCommand', (call, reply) => {
      if (mode === 'session') {
        const { terminal_id, action } = call.request
        if (action === 'start') observed.launch = call.request
        if (action === 'input') observed.control = call.request
        if (action === 'ack') observed.ack = call.request
        const data = action === 'read' && observed.control ? Buffer.from('echo') : Buffer.alloc(0)
        reply(null, { terminal_id, launch_call_id: 'fixture-call', running: true, state: 'input', columns: 128, rows: 48,
          next_offset: data.length, total_bytes: observed.control ? 4 : 0,
          events: data.length ? [{ offset: 0, source: 'pty', data }] : [] })
        return
      }
      if (mode === 'disconnect') {
        if (call.request.action === 'start') {
          observed.executions++
          reply({ code: grpc.status.UNAVAILABLE, details: 'launch response lost' })
        } else if (observed.requests.filter(name => name === 'runCommand').length === 2) {
          reply({ code: grpc.status.UNAVAILABLE, details: 'temporary disconnect' })
        } else reply(null, { terminal_id: call.request.terminal_id, launch_call_id: 'fixture-call', state: 'exited',
          next_offset: 2, total_bytes: 2, events: [{ source: 'stdout', data: Buffer.from('ok') }] })
        return
      }
      const first = observed.requests.filter(name => name === 'runCommand').length === 1
      if (mode === 'before' && first) {
        reply({ code: grpc.status.PERMISSION_DENIED, details: 'EXECUTOR_PRE_DISPATCH:GRANT_INVALID' })
        return
      }
      void run(process.execPath, ['-e', "require('node:fs').appendFileSync(process.argv[1], 'effect\\n')", counter], { windowsHide: true }).then(() => {
        observed.executions += 1
        if (mode === 'after') reply({ code: grpc.status.PERMISSION_DENIED, details: 'GRANT_EXPIRED' })
        else reply(null, { exit_code: 0, terminal_id: call.request.terminal_id, launch_call_id: 'fixture-call', state: 'exited' })
      }, reply)
    })
  })
  const port = await new Promise((resolve, reject) => server.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (error, port) => error ? reject(error) : resolve(port)))
  const endpoint = { address: `127.0.0.1:${port}`, identityPath: join(root, 'identity.json') }
  const runtime = { current: { config: { executor: endpoint, worker: { timeoutMs: 5000, outputLimitBytes: 65536 } } } }
  const client = await ExecutorClient.create(root, runtime, endpoint)
  client.setAuthorityValidator((authority, permission, projectId) => {
    if (!authorityAllows(authority, permission, projectId)) throw new Error('permission denied')
    return authority
  })
  t.after(async () => { client.close(); server.forceShutdown(); await rm(root, { recursive: true, force: true }) })
  const invocation = {
    callId: 'fixture-call', terminalId: 'terminal_550e8400-e29b-41d4-a716-446655440000', taskId: 'fixture-task', runId: 'fixture-run', projectId: 'fixture-project', agentId: 'fixture-agent',
    workspaceId: 'fixture-workspace', workspacePaths: [root], signal: new AbortController().signal,
    authorization: { clientId: 'fixture-user', authEpoch: 0, policyRevision: 1, permissions: ['process.execute'], projectIds: ['fixture-project'] },
    capabilityId: 'terminal_command_run', arguments: { command: 'echo hello', shell_executable_path: '/bin/sh', execution_limit_ms: 5000 }
  }
  return { client, invocation, observed, counter }
}

test('list_terminals requests only terminals scoped to the agent and workspace', async t => {
  const { client, invocation, observed } = await fixture(t, 'session')
  const result = await client.execute({ ...invocation, capabilityId: 'list_terminals', arguments: {} })
  const [session] = result.content.structured_content.terminals
  assert.equal(session.launch_call_id, 'original')
  assert.equal(session.unread_bytes, 17)
  assert.equal(session.output_limit_bytes, 1073741824)
  assert.equal(observed.grants[0].agent_id, invocation.agentId)
  assert.equal(observed.grants[0].workspace_id, invocation.workspaceId)
  assert.deepEqual(observed.grants[0].allowed_actions, ['ListTerminals'])
})

test('interactive command returns at input and accepts a separate interaction by terminal ID', async t => {
  const { client, invocation, observed } = await fixture(t, 'session')
  const launch = await client.execute({ ...invocation, arguments: { command: 'echo', shell_executable_path: '/bin/sh', tty: true } })
  const session = launch.content.structured_content
  assert.equal(session.running, true)
  assert.equal(observed.launch.launch_call_id, invocation.callId)
  assert.equal(observed.launch.shell_executable_path, '/bin/sh')
  const control = { ...invocation, capabilityId: 'terminal_interact', callId: 'next', agentInitiated: true }
  await assert.rejects(client.execute({ ...control, arguments: { terminal_id: session.terminal_id, input: '界'.repeat(1501) } }), { code: 'INVALID_INPUT' })
  const receipt = backgroundReceipt({ id: invocation.callId, capability_id: invocation.capabilityId, terminal_id: invocation.terminalId, state: 'QUEUED' })
  assert.equal(session.terminal_id, receipt.terminal_id)
  const result = await client.execute({ ...control, arguments: { terminal_id: session.terminal_id, input: 'echo' } })
  assert.equal(observed.control.terminal_id, session.terminal_id)
  assert.equal(observed.control.input, 'echo')
  assert.equal(result.content.structured_content.output, 'echo')
  assert.equal(observed.ack, undefined)
  await result.acknowledgeTerminal()
  assert.equal(observed.ack.end_offset, 4)
})

test('lost launch responses and interrupted reads resume by terminal ID without running the command twice', async t => {
  const { client, invocation, observed } = await fixture(t, 'disconnect')
  const result = await client.execute(invocation)
  assert.equal(result.content.structured_content.output, 'ok')
  assert.equal(observed.executions, 1)
})

test('an authorization error returned after a command side effect never replays that command', async t => {
  const { client, invocation, observed, counter } = await fixture(t, 'after')
  await assert.rejects(client.execute(invocation), error => error instanceof ExecutorCallError && error.message === 'GRANT_EXPIRED')
  assert.equal(await readFile(counter, 'utf8'), 'effect\n')
  assert.equal(observed.executions, 1)
  assert.equal(observed.installations, 1)
  assert.equal(observed.requests.filter(name => name === 'runCommand').length, 1)
})

test('an explicit pre-dispatch grant rejection rebuilds authorization and executes once', async t => {
  const { client, invocation, observed, counter } = await fixture(t, 'before')
  await client.execute(invocation)
  assert.equal(await readFile(counter, 'utf8'), 'effect\n')
  assert.equal(observed.executions, 1)
  assert.equal(observed.installations, 2)
  assert.equal(observed.requests.filter(name => name === 'runCommand').length, 2)
})

test('already cancelled requests send neither identity nor pairing nor business RPCs', async t => {
  const { client, observed } = await fixture(t, 'before')
  const controller = new AbortController(), reason = new Error('cancelled before authentication')
  controller.abort(reason)
  await assert.rejects(client.health(controller.signal), error => error === reason)
  assert.deepEqual(observed.requests, [])
})

test('rotating a shared GrantLease keeps the older lease renewal timer alive until active calls finish', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lens-grant-rollover-'))
  const definition = protoLoader.loadSync(fileURLToPath(new URL('../proto/executor.proto', import.meta.url)), { keepCase: true, longs: Number, defaults: true })
  const loaded = grpc.loadPackageDefinition(definition)
  const server = new grpc.Server()
  let installations = 0
  let releaseFirst
  let signalFirstEntered
  const firstCallActive = new Promise(resolve => { signalFirstEntered = resolve })
  let readCount = 0
  const handler = callback => (call, reply) => callback(call, reply)
  server.addService(loaded.lens.executor.v1.Executor.service, {
    identity: handler((_call, reply) => reply(null, { executor_boot_id: 'boot-r' })),
    pairStatus: handler((_call, reply) => reply(null, { status: 'active' })),
    health: handler((_call, reply) => reply(null, { status: 'ok' })),
    revokeScope: handler((call, reply) => reply(null, { scope_epoch: call.request.scope_epoch, executor_boot_id: 'boot-r' })),
    installGrant: handler((_call, reply) => {
      // First lease gets a 4000ms TTL (within the 5000ms rotation window) so call B immediately rotates to lease-2.
      const id = `lease-${++installations}`
      reply(null, { grant_id: id, executor_boot_id: 'boot-r', ttl_ms: id === 'lease-1' ? 4000 : 25000 })
    }),
    renewGrant: handler((call, reply) => {
      reply(null, { grant_id: call.request.grant_id, executor_boot_id: 'boot-r', ttl_ms: 25000 })
    }),
    readFile: handler((_call, reply) => {
      readCount++
      if (readCount === 1) {
        signalFirstEntered()
        releaseFirst = () => reply(null, { content: 'first', truncated: false, size_bytes: 5, kind: 'file', eof: true })
      } else {
        reply(null, { content: 'second', truncated: false, size_bytes: 6, kind: 'file', eof: true })
      }
    })
  })
  const port = await new Promise((resolve, reject) => server.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (error, port) => error ? reject(error) : resolve(port)))
  const endpoint = { address: `127.0.0.1:${port}`, identityPath: join(root, 'identity.json') }
  const runtime = { current: { config: { executor: endpoint, worker: { timeoutMs: 20000, outputLimitBytes: 65536 } } } }
  const client = await ExecutorClient.create(root, runtime, endpoint)
  client.setAuthorityValidator((authority, permission, projectId) => {
    if (!authorityAllows(authority, permission, projectId)) throw new Error('permission denied')
    return authority
  })
  t.after(async () => { releaseFirst?.(); client.close(); server.forceShutdown(); await rm(root, { recursive: true, force: true }) })
  const authority = { clientId: 'user-r', authEpoch: 0, policyRevision: 1, permissions: ['file.read'], projectIds: ['proj-r'] }
  const cleared = []
  const renewalHandles = []
  const originalClearInterval = globalThis.clearInterval
  const originalSetInterval = globalThis.setInterval
  t.mock.method(globalThis, 'setInterval', (...args) => {
    const handle = originalSetInterval(...args)
    if (args[1] === 10000) renewalHandles.push(handle)
    return handle
  })
  t.mock.method(globalThis, 'clearInterval', (handle) => {
    cleared.push(handle)
    return originalClearInterval(handle)
  })
  const callA = ExecutorClient.withAuthority(authority, () => client.call('readFile', { workspace_id: 'ws', workspace_paths: [root], path: 'a.txt' }, 20000), 'proj-r')
  await firstCallActive
  const lease1Timer = renewalHandles.at(-1)
  assert.ok(lease1Timer !== undefined, 'expected lease-1 renewal timer to be created')
  await ExecutorClient.withAuthority(authority, () => client.call('readFile', { workspace_id: 'ws', workspace_paths: [root], path: 'b.txt' }, 20000), 'proj-r')
  assert.equal(installations, 2)
  assert.equal(cleared.includes(lease1Timer), false, 'lease-1 renewal timer must remain active while call A is running')
  releaseFirst()
  await callA
  assert.equal(cleared.includes(lease1Timer), true, 'lease-1 renewal timer must be cleared once call A completes')
})
