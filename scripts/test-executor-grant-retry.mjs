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
    listTerminalSessions: handler('listTerminalSessions', (call, reply) => {
      reply(null, { sessions: [{ session_id: 's', launch_call_id: 'original', command: 'echo hello',
        running: true, unread_bytes: 17, cursor: '1:2', output_limit_bytes: 1073741824 }] })
    }),
    runCommand: handler('runCommand', (call, reply) => {
      if (mode === 'session') {
        if (call.request.control) {
          observed.control = call.request
          observed.finish()
          reply(null, { exit_code: 0, stdout: 'echo', session_id: call.request.session_id })
        } else {
          observed.launch = call.request
          const metadata = new grpc.Metadata()
          metadata.set('x-lens-session-id', call.request.session_id)
          observed.finish = () => reply(null, { exit_code: 0, stdout: 'echo' })
          call.sendMetadata(metadata)
        }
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
        else reply(null, { exit_code: 0, stdout: '', stderr: '' })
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
    callId: 'fixture-call', taskId: 'fixture-task', runId: 'fixture-run', projectId: 'fixture-project', agentId: 'fixture-agent',
    workspaceId: 'fixture-workspace', workspacePaths: [root], signal: new AbortController().signal,
    authorization: { clientId: 'fixture-user', authEpoch: 0, policyRevision: 1, permissions: ['process.execute'], projectIds: ['fixture-project'] },
    capabilityId: 'terminal_command_run', arguments: { command: 'echo hello', shell_executable_path: '/bin/sh', execution_limit_ms: 5000 }
  }
  return { client, invocation, observed, counter }
}

test('list_terminal_sessions requests only sessions scoped to the agent and workspace', async t => {
  const { client, invocation, observed } = await fixture(t, 'session')
  const result = await client.execute({ ...invocation, capabilityId: 'list_terminal_sessions', arguments: {} })
  const [session] = result.content.structured_content.sessions
  assert.equal(session.launch_call_id, 'original')
  assert.equal(session.unread_bytes, 17)
  assert.equal(session.output_limit_bytes, 1073741824)
  assert.equal(observed.grants[0].agent_id, invocation.agentId)
  assert.equal(observed.grants[0].workspace_id, invocation.workspaceId)
  assert.deepEqual(observed.grants[0].allowed_actions, ['ListTerminalSessions'])
})

test('interactive command returns at spawn and accepts a separate control Call by launch ID', async t => {
  const { client, invocation, observed } = await fixture(t, 'session')
  const launch = await client.execute({ ...invocation, arguments: { command: 'echo', shell_executable_path: '/bin/sh', interactive: true } })
  const session = launch.content.structured_content
  assert.equal(session.running, true)
  assert.equal(observed.launch.launch_call_id, invocation.callId)
  assert.equal(observed.launch.shell_executable_path, '/bin/sh')
  await assert.rejects(client.execute({ ...invocation, arguments: { session_id: session.session_id, stdin: '界'.repeat(1501) } }), { code: 'INVALID_INPUT' })
  assert.notEqual(session.session_id, invocation.callId)
  const receipt = backgroundReceipt({ id: invocation.callId, capability_id: invocation.capabilityId, input: invocation.arguments, state: 'QUEUED' })
  assert.equal(session.session_id, receipt.session_id)
  const result = await client.execute({ ...invocation, callId: 'next', agentInitiated: true, arguments: { launch_call_id: invocation.callId, stdin: 'echo' } })
  assert.equal(observed.control.session_id, session.session_id)
  assert.equal(observed.control.stdin, 'echo')
  assert.equal(observed.control.acknowledge, true)
  assert.equal(result.content.structured_content.stdout, 'echo')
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
