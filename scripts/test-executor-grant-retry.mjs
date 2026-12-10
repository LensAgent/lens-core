import assert from 'node:assert/strict'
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
import { RevertAdapter } from '../src/adapters/revert.ts'
import { authorityAllows } from '../src/contracts/authorization.ts'

const run = promisify(execFile)
const { URL, AbortController } = globalThis

async function fixture(t, mode) {
  const root = await mkdtemp(join(tmpdir(), 'lens-grant-retry-'))
  const counter = join(root, 'effects.txt')
  const definition = protoLoader.loadSync(fileURLToPath(new URL('../proto/executor.proto', import.meta.url)), { keepCase: true, longs: Number, defaults: true })
  const loaded = grpc.loadPackageDefinition(definition)
  const server = new grpc.Server()
  const observed = { requests: [], executions: 0, installations: 0, grants: [], pdfReads: [] }
  const handler = (name, callback) => (call, reply) => { observed.requests.push(name); callback(call, reply) }
  server.addService(loaded.lens.executor.v1.Executor.service, {
    identity: handler('identity', (_call, reply) => reply(null, { executor_boot_id: 'fixture-boot' })),
    pairStatus: handler('pairStatus', (_call, reply) => reply(null, { status: 'active' })),
    health: handler('health', (_call, reply) => reply(null, { status: 'ok' })),
    revokeScope: handler('revokeScope', (call, reply) => reply(null, { scope_epoch: call.request.scope_epoch, executor_boot_id: 'fixture-boot' })),
    installGrant: handler('installGrant', (call, reply) => {
      observed.grants.push(call.request)
      reply(null, { grant_id: `grant-${++observed.installations}`, executor_boot_id: 'fixture-boot', expires_at_ms: call.request.expires_at_ms })
    }),
    readPdf: handler('readPdf', (call, reply) => {
      observed.pdfReads.push({ request: call.request, grant: call.metadata.get('x-lens-grant-id') })
      reply(null, { file_hash: 'a'.repeat(64), page_count: 4, pages: [{ page: 2, text: 'Item Amount', warnings: [],
        tables: [{ rows: [{ cells: ['Item', 'Amount'] }], x: 10, y: 20, width: 100, height: 30, warnings: [] }] }], truncated: false, next_page: 0 })
    }),
    revertCall: handler('revertCall', (call, reply) => {
      const callId = call.request.call_ids[0]
      observed.revertTask = call.metadata.get('x-lens-task-id')
      reply(null, {
        calls: call.request.force ? [{ call_id: callId, files: [{ path: 'note.txt', action: 'restored' }] }] : [],
        conflicts: [{ call_id: callId, path: 'note.txt', reason: 'content_changed' }]
      })
    }),
    runCommand: handler('runCommand', (_call, reply) => {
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
    capabilityId: 'terminal_command_run', arguments: { command: process.execPath, args: [], timeout_ms: 5000 }
  }
  return { client, invocation, observed, counter }
}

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

test('PDF extraction retains table contracts and requires a scoped file-read grant', async t => {
  const { client, invocation, observed } = await fixture(t, 'pdf')
  const request = { ...invocation, capabilityId: 'read_pdf', arguments: { path: 'report.pdf', start_page: 2, end_page: 4, max_chars: 1000, extract_tables: true } }
  await assert.rejects(client.execute(request), /permission denied/)
  assert.equal(observed.pdfReads.length, 0)
  assert.equal(observed.installations, 0)
  const authorized = { ...request, authorization: { ...invocation.authorization, permissions: ['file.read'] } }
  const result = await client.execute(authorized)
  assert.deepEqual(observed.grants[0].allowed_actions, ['ReadPdf'])
  assert.equal(observed.grants[0].project_id, invocation.projectId)
  assert.equal(observed.grants[0].workspace_id, invocation.workspaceId)
  assert.deepEqual(observed.grants[0].workspace_paths, invocation.workspacePaths)
  assert.deepEqual(observed.pdfReads[0].grant, ['grant-1'])
  assert.deepEqual(observed.pdfReads[0].request, { workspace_paths: invocation.workspacePaths, path: 'report.pdf', full_access: false,
    start_page: 2, end_page: 4, max_chars: 1000, extract_tables: true })
  assert.deepEqual(result.content.structured_content.pages[0].tables[0].rows[0].cells, ['Item', 'Amount'])
  assert.equal(result.capture, 'complete')
  await assert.rejects(client.execute({ ...authorized, projectId: 'foreign-project' }), /permission denied/)
  assert.equal(observed.pdfReads.length, 1)
})

test('revert preserves applied changes and associates their grant and audit with the task', async t => {
  const { client, invocation, observed } = await fixture(t, 'revert')
  const adapter = new RevertAdapter({ getCall: () => ({ workspace_id: invocation.workspaceId }) }, client)
  const request = { ...invocation, arguments: { call_ids: ['prior'] },
    authorization: { ...invocation.authorization, permissions: ['file.write'] } }
  const refused = await adapter.execute(request)
  assert.equal(refused.errorCode, 'REVERT_CONFLICT')
  const applied = await adapter.execute({ ...request, arguments: { ...request.arguments, force: true } })
  assert.equal(applied.content.structured_content.reverted_calls[0].call_id, 'prior')
  assert.equal(applied.content.structured_content.conflicts[0].reason, 'content_changed')
  assert.equal(observed.grants[0].run_id, invocation.runId)
  assert.equal(observed.grants[0].project_id, invocation.projectId)
  assert.deepEqual(observed.revertTask, [invocation.taskId])
})
