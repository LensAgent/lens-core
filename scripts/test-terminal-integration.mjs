import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { id } from '../src/core/codec.ts'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { ExecutorClient } from '../src/adapters/executor.ts'
import { authorityAllows } from '../src/contracts/authorization.ts'
import { withPairFileLock, writePairFile } from '../src/core/pair-file.ts'

// Opt in with LENS_EXECUTOR_CHECKOUT pointing at a dependency-installed Executor checkout.
const checkout = process.env.LENS_EXECUTOR_CHECKOUT

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'lens-terminal-rpc-')))
  const workspace = join(root, 'work')
  const config = join(root, 'shells.json')
  const listener = createServer()
  listener.listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const { port } = listener.address()
  await new Promise(resolve => listener.close(resolve))
  await mkdir(workspace)
  const executable = await realpath(process.execPath)
  await writeFile(config, JSON.stringify({ shells: [{ executable, scriptArgs: ['-e'] }] }))
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('EXECUTOR_')))
  const child = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), resolve(checkout, 'src/main.ts')], {
    cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...env, EXECUTOR_HOST: '127.0.0.1', EXECUTOR_PORT: String(port), EXECUTOR_SHELL_CONFIG_PATH: config,
      EXECUTOR_ALLOWED_PARENT_DIR: workspace }
  })
  const exited = once(child, 'exit')
  const endpoint = { address: '127.0.0.1:' + port, identityPath: join(root, 'identity.json') }
  const worker = { timeoutMs: 20000, outputLimitBytes: 65536 }
  const runtime = { current: { config: { executor: endpoint, worker } } }
  let client
  t.after(async () => {
    client?.close()
    if (child.exitCode === null && child.signalCode === null) child.kill()
    await exited
    await rm(root, { recursive: true, force: true, maxRetries: 4 })
  })
  const lines = createInterface({ input: child.stdout })
  for await (const line of lines) if (line === 'lens-executor listening at ' + endpoint.address) break
  client = await ExecutorClient.create(root, runtime)
  client.setAuthorityValidator((authority, permission, project) => {
    assert.ok(authorityAllows(authority, permission, project))
    return authority
  })
  await assert.rejects(client.health(), { code: 'EXECUTOR_PAIR_PENDING' })
  const pair = join(root, 'config', 'pair.json')
  await withPairFileLock(pair, async () => {
    const document = JSON.parse(await readFile(pair, 'utf8'))
    assert.equal(document.clients.length, 1)
    Object.assign(document.clients[0], { state: 'active', isVerified: true })
    document.revision++
    await writePairFile(pair, JSON.stringify(document))
  })
  for (let i = 0; ; i++) {
    try { await client.health(); break }
    catch (error) {
      if (error.code !== 'EXECUTOR_PAIR_PENDING' || i > 100) throw error
      await delay(25)
    }
  }
  const call = (capabilityId, args, extra = {}) => client.execute({
    capabilityId, callId: randomUUID(), taskId: 'task', runId: 'run', projectId: 'project', agentId: 'owner',
    workspaceId: 'work', workspacePaths: [workspace], agentInitiated: true, signal: t.signal,
    authorization: { clientId: 'fixture', authEpoch: 0, policyRevision: 1, permissions: ['process.execute'], projectIds: ['project'] },
    arguments: args, ...extra
  })
  const start = args => call('terminal_command_run', { shell_executable_path: executable, ...args },
    { terminalId: id('terminal') })
  return { call, start }
}

test('real Executor handles Pipe and PTY calls, all four views, acknowledgement and release',
  { skip: !checkout, timeout: 45000 }, async t => {
    const { call, start } = await fixture(t)
    const data = result => result.content.structured_content
    const list = async () => data(await call('list_terminals', {})).terminals

    const pipe = await start({ command: 'console.log("\\x1b[31mred\\x1b[0m\\nred")' })
    assert.equal(pipe.contentFormat, 'structured')
    assert.equal(data(pipe).exit_code, 0)
    assert.equal(data(pipe).output.trim(), 'red [×2]')
    const pipeId = data(pipe).terminal_id
    const raw = await call('terminal_read', { terminal_id: pipeId, view: 'raw', offset: 0 })
    assert.ok(data(raw).output.includes('\x1b[31mred\x1b[0m'))
    const plain = await call('terminal_read', { terminal_id: pipeId, view: 'stream', compact: false, offset: 0 })
    assert.equal(data(plain).output.trim(), 'red\nred')
    assert.ok((await list())[0].unread_bytes > 0)
    await pipe.acknowledgeTerminal()
    assert.equal((await list())[0].unread_bytes, 0)
    await pipe.terminalRecords[0].release(data(pipe).total_bytes, t.signal)
    assert.deepEqual(await list(), [])

    const tty = await start({
      tty: true, view: 'screen',
      command: 'process.stdin.setRawMode(true);process.stdout.write("\\x1b[2J\\x1b[Hchoose");process.stdin.once("data", b=>process.exit(b[0]===113?0:1))'
    })
    const terminal_id = data(tty).terminal_id
    assert.notEqual(terminal_id, pipeId)
    assert.equal(data(tty).running, true)
    assert.match(data(tty).output, /choose/u)
    assert.deepEqual(data(await call('list_terminals', {}, { agentId: 'other' })).terminals, [])
    await assert.rejects(call('terminal_read', { terminal_id }, { agentId: 'other' }), /unavailable/u)
    const peer = { authorization: { clientId: 'peer', authEpoch: 2, policyRevision: 3, permissions: ['process.execute'], projectIds: ['project'] } }
    assert.equal(data(await call('list_terminals', {}, peer)).terminals[0].terminal_id, terminal_id)
    const resized = await call('terminal_interact', { terminal_id, action: 'resize', columns: 80, rows: 30, view: 'screen' }, peer)
    assert.equal(data(resized).output.split('\n').length, 30)
    const shot = await call('terminal_read', { terminal_id, view: 'screenshot' }, peer)
    assert.equal(shot.artifacts[0].mediaType, 'image/png')
    const png = Buffer.from(shot.artifacts[0].bytes)
    assert.equal(png.readUInt32BE(16), 640)
    assert.equal(png.readUInt32BE(20), 480)
    await shot.acknowledgeTerminal()
    assert.equal((await list())[0].unread_bytes, 0)
    const done = await call('terminal_interact', { terminal_id, input: 'q' })
    const [record] = done.terminalRecords
    let page = await record.read(0, 0, t.signal)
    while (page.running) page = await record.read(page.next_offset, page.next_event_index, t.signal, page.revision)
    assert.equal(page.exit_code, 0, page.signal)
    await record.release(page.total_bytes, t.signal)
    assert.deepEqual(await list(), [])
  })
