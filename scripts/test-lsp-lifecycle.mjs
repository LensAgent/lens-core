import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readFile, rm, writeFile, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { LspPool } from '../src/adapters/lsp.ts'
import { LspProcess } from '../src/execution/lsp-process.ts'

const { AbortController } = globalThis
const childSource = `
import { writeFileSync } from 'node:fs';
writeFileSync(process.argv[2], String(process.pid));
const mode = process.argv[3];
if (mode === 'no-read') { setInterval(()=>{}, 1000); }
else {
let buffer = Buffer.alloc(0);
const send = data => { const body=JSON.stringify(data); process.stdout.write('Content-Length: '+Buffer.byteLength(body)+'\\r\\n\\r\\n'+body); };
process.stdin.on('data', chunk => {
 buffer=Buffer.concat([buffer,chunk]);
 for (;;) {
  const end=buffer.indexOf('\\r\\n\\r\\n'); if(end<0)return;
  const length=Number(/Content-Length: (\\d+)/i.exec(buffer.subarray(0,end).toString())[1]);
  if(buffer.length<end+4+length)return;
  const message=JSON.parse(buffer.subarray(end+4,end+4+length));buffer=buffer.subarray(end+4+length);
  if(message.method==='initialize') {
   if(mode==='hang-init')continue;
   if(mode==='reject') { send({jsonrpc:'2.0',id:message.id,error:{code:-1,message:'fixture'}});continue; }
   const reply=()=>send({jsonrpc:'2.0',id:message.id,result:{}});
   if(mode==='long-init')setTimeout(reply,30500);
   else if(mode==='slow-init')setTimeout(reply,150);else reply();
  } else if(message.method==='exit') process.exit(0);
  else if(message.method==='shutdown') send({jsonrpc:'2.0',id:message.id,result:null});
  else if(message.method==='crash')process.exit(1);
  else if(message.method==='hang')continue;
  else if(message.id!==undefined) {
   if(mode==='stderr')process.stderr.write('x'.repeat(2000000));
   const reply=()=>send({jsonrpc:'2.0',id:message.id,result:{pid:process.pid}});
   if(mode==='long-request')setTimeout(reply,30500);else reply();
  }
 }
});
}
`

async function fixture(t, mode, overrides = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'lens-lsp-')))
  const script = join(root, 'server.mjs')
  const pidPath = join(root, 'pid')
  await writeFile(script, childSource)
  const pool = new LspPool({ fixture: { command: process.execPath, args: [script, pidPath, mode], requestTimeoutMs: 1000, maxSessions: 1, idleTimeoutMs: 10000, ...overrides } })
  t.after(async () => { await pool.close(); await rm(root, { recursive: true, force: true }) })
  return { root, script, pidPath, pool, request: (method = 'echo', session = 'one', signal = new AbortController().signal) => pool.request('fixture', [root], session, method, {}, signal) }
}
async function stopped(pidPath) {
  const pid = Number(await readFile(pidPath, 'utf8'))
  for (let i = 0; i < 100; i++) {
    try { process.kill(pid, 0) } catch { return }
    await delay(10)
  }
  assert.fail('LSP child remained alive')
}

test('configured LSP timeouts above 30 seconds apply to initialization and requests', async t => {
  await Promise.all(['long-init', 'long-request'].map(async mode => {
    const f = await fixture(t, mode, { requestTimeoutMs: 45000 })
    assert.ok((await f.request()).response.pid > 0)
  }))
})

test('LSP close waits for exit notification and bounds a blocked notification', async t => {
  const f = await fixture(t, 'normal')
  for (const blocked of [false, true]) {
    const child = new LspProcess(process.execPath, [f.script, f.pidPath, 'normal'], f.root, 65536, 70000)
    t.after(() => child.close())
    await child.request('initialize', {})
    child.markInitialized()
    const notify = child.notify.bind(child)
    let sent = false, aborted = false
    child.notify = async (method, params, closing, signal) => {
      if (method === 'exit') {
        assert.ok(signal)
        if (blocked) {
          await delay(5000, undefined, { signal }).catch(error => { aborted = true; throw error })
        } else {
          await delay(30)
          assert.equal(child.closed, false)
        }
      }
      await notify(method, params, closing, signal)
      if (method === 'exit') sent = true
    }
    await child.close()
    assert.equal(sent, !blocked)
    assert.equal(aborted, blocked)
    await stopped(f.pidPath)
  }
})

test('initialization failure and timeout release the actual child process', async t => {
  for (const mode of ['reject', 'hang-init']) {
    const f = await fixture(t, mode, { requestTimeoutMs: 2000 })
    await assert.rejects(f.request())
    await f.pool.close()
    await stopped(f.pidPath)
  }
})

test('stderr flood, session cap, request deadline and idle eviction remain bounded', async t => {
  const f = await fixture(t, 'stderr', { idleTimeoutMs: 100, requestTimeoutMs: 2000 })
  assert.ok((await f.request()).response.pid > 0)
  await assert.rejects(f.request('echo', 'two'), { code: 'LSP_SESSION_LIMIT' })
  await assert.rejects(f.request('hang'), { code: 'LSP_TIMEOUT' })
  await delay(200)
  await stopped(f.pidPath)
  assert.ok((await f.request('echo', 'two')).response.pid > 0)
  await f.pool.close()
  await stopped(f.pidPath)
  await assert.rejects(f.request(), { code: 'LSP_SERVER_UNAVAILABLE' })
})

test('one caller cancelling shared initialization does not cancel another caller', async t => {
  const f = await fixture(t, 'slow-init')
  const controller = new AbortController()
  const first = f.request('echo', 'one', controller.signal)
  const rejected = assert.rejects(first, /fixture cancellation/)
  const second = f.request()
  controller.abort(new Error('fixture cancellation'))
  await rejected
  assert.ok((await second).response.pid > 0)
})

test('closing during initialization kills the child and never retries its request', async t => {
  const f = await fixture(t, 'hang-init')
  const pending = assert.rejects(f.request())
  for (let i = 0; i < 100; i++) {
    if (await readFile(f.pidPath, 'utf8').catch(() => '')) break
    await delay(10)
  }
  await f.pool.close()
  await pending
  await stopped(f.pidPath)
})

test('blocked stdin is bounded and caller cancellation releases pending work', async t => {
  const f = await fixture(t, 'no-read')
  const child = new LspProcess(process.execPath, [f.script, f.pidPath, 'no-read'], f.root, 65536, 70000)
  t.after(() => child.close())
  for (let i = 0; i < 500; i++) {
    if (await readFile(f.pidPath, 'utf8').catch(() => '')) break
    await delay(10)
  }
  assert.ok(await readFile(f.pidPath, 'utf8'))
  const controller = new AbortController()
  const results = Array.from({ length: 20 }, () => child.request('blocked', { content: 'x'.repeat(60000) }, controller.signal).catch(error => error))
  await delay(100)
  controller.abort(new Error('stop blocked writes'))
  assert.ok((await Promise.all(results)).every(value => value instanceof Error))
  await child.close()
  await stopped(f.pidPath)
})

test('a crashed initialized child releases the cap for a different session without waiting for idle eviction', async t => {
  const f = await fixture(t, 'normal', { idleTimeoutMs: 60000, requestTimeoutMs: 2000 })
  const first = await f.request()
  await assert.rejects(f.request('crash'), { code: 'LSP_SERVER_UNAVAILABLE' })
  await stopped(f.pidPath)
  const second = await f.request('echo', 'two')
  assert.notEqual(second.response.pid, first.response.pid)
  assert.equal(second.restarted, true)
  // The limit still applies to live clients and the successful replacement is reused.
  await assert.rejects(f.request('echo', 'three'), { code: 'LSP_SESSION_LIMIT' })
  const reused = await f.request('echo', 'two')
  assert.equal(reused.response.pid, second.response.pid)
  assert.equal(reused.restarted, false)
  // A later explicit request for the same crashed key also starts a new process.
  await assert.rejects(f.request('crash', 'two'), { code: 'LSP_SERVER_UNAVAILABLE' })
  const replacement = await f.request('echo', 'two')
  assert.notEqual(replacement.response.pid, second.response.pid)
  assert.equal(replacement.restarted, true)
})
