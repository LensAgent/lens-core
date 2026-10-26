import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { gzipSync } from 'node:zlib'
import { readFileSync } from 'node:fs'
import { URL } from 'node:url'
import { parse } from 'jsonc-parser'
import { CapabilityRegistry } from '../src/runtime/capabilities.ts'
import { adapterTarget } from '../src/runtime/manifests.ts'
import { decidePolicy } from '../src/runtime/policy.ts'
import { webCapabilities, searchContent } from '../src/adapters/web.ts'

const { AbortController, AbortSignal, Buffer, setTimeout } = globalThis
const registry = new CapabilityRegistry(adapterTarget('node'))
for (const capability of webCapabilities()) registry.register(capability)
const invoke = (url, args = {}, options = {}) => registry.execute({
  callId: 'web-test', capabilityId: 'web_fetch', projectId: 'test', agentId: null,
  workspaceId: 'test', workspacePaths: [], arguments: { url, ...args },
  fullAccess: true, signal: AbortSignal.timeout(5000), ...options
})

async function server(t, handler) {
  const instance = createServer(handler)
  instance.listen(0, '127.0.0.1')
  await once(instance, 'listening')
  t.after(() => { instance.closeAllConnections(); return new Promise(resolve => instance.close(resolve)) })
  return `http://localhost:${instance.address().port}`
}

test('Fetch converts HTML, resolves relative resources after redirect and retains raw HTML', async t => {
  const html = '<html><body><h1>Guide</h1><p>A &amp; B <a href="./next">next</a><img src="/image.png"></p><script>hidden-script</script><style>hidden-style</style></body></html>'
  const root = await server(t, (req, res) => {
    if (req.url === '/redirect') { res.writeHead(302, { location: '/docs/page' }); res.end(); return }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(html)
  })
  const markdown = (await invoke(`${root}/redirect`)).content
  assert.equal(markdown.url, `${root}/docs/page`)
  assert.ok(markdown.content.includes('# Guide'))
  assert.ok(markdown.content.includes(`${root}/docs/next`))
  assert.ok(markdown.content.includes(`${root}/image.png`))
  assert.ok(!markdown.content.includes('hidden-'))
  const text = (await invoke(root, { format: 'text' })).content.content
  assert.ok(text.includes('Guide\n\nA & B next'))
  assert.ok(!text.includes('hidden-'))
  assert.equal((await invoke(root, { format: 'html' })).content.content, html)
})

test('Public-only fetch rejects private addresses and non-HTTP URLs before contacting a server', async () => {
  for (const url of ['http://127.0.0.1', 'http://10.0.0.1', 'http://169.254.169.254', 'http://[::1]', 'http://[::ffff:127.0.0.1]']) {
    await assert.rejects(invoke(url, {}, { fullAccess: false }), { code: 'WEB_ADDRESS_DENIED' })
  }
  await assert.rejects(invoke('data:text/plain,hello'), { code: 'WEB_URL_INVALID' })
  await assert.rejects(invoke('relative/path'), { code: 'WEB_URL_INVALID' })
})

test('Redirect destinations are revalidated and redirect loops are bounded', async t => {
  const root = await server(t, (req, res) => {
    res.writeHead(302, { location: req.url === '/invalid' ? 'data:text/plain,hello' : '/loop' }); res.end()
  })
  await assert.rejects(invoke(`${root}/invalid`), { code: 'WEB_URL_INVALID' })
  await assert.rejects(invoke(`${root}/loop`), { code: 'WEB_REDIRECT_INVALID' })
})

test('Binary responses become artifacts; HTTP errors do not become successful page content', async t => {
  const root = await server(t, (req, res) => {
    if (req.url === '/missing') { res.writeHead(404); res.end('missing'); return }
    res.writeHead(200, { 'content-type': 'application/octet-stream' }); res.end(Buffer.from([0, 1, 255]))
  })
  const output = await invoke(root)
  assert.deepEqual(output.artifacts[0].bytes, Buffer.from([0, 1, 255]))
  assert.equal(output.content.media_type, 'application/octet-stream')
  await assert.rejects(invoke(`${root}/missing`), { code: 'WEB_HTTP_ERROR' })
})

test('Response size is enforced while streaming and after decompression', async t => {
  const oversized = Buffer.alloc(5 * 1024 * 1024 + 1, 65)
  const root = await server(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain', ...(req.url === '/gzip' ? { 'content-encoding': 'gzip' } : {}) })
    if (req.url === '/gzip') res.end(gzipSync(oversized))
    else { res.write(oversized.subarray(0, 100)); res.end(oversized.subarray(100)) }
  })
  await assert.rejects(invoke(root), { code: 'WEB_RESPONSE_TOO_LARGE' })
  await assert.rejects(invoke(`${root}/gzip`), { code: 'WEB_RESPONSE_TOO_LARGE' })
})

test('Body stalls and active requests respect deadline and cancellation', async t => {
  const root = await server(t, (_req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.flushHeaders(); res.write('waiting') })
  const start = Date.now()
  await assert.rejects(invoke(root, { timeout: 0.04 }), error => ['AbortError', 'TimeoutError'].includes(error.name))
  assert.ok(Date.now() - start < 2000)
  const controller = new AbortController()
  const waiting = invoke(root, {}, { signal: controller.signal })
  const timer = setTimeout(() => controller.abort(), 20)
  try { await assert.rejects(waiting, error => error.name === 'AbortError') }
  finally { globalThis.clearTimeout(timer) }
  await assert.rejects(invoke(root, { timeout: 0.0015 }), error => ['AbortError', 'TimeoutError'].includes(error.name))
})

test('Truncated compressed bodies and invalid declared text encodings fail clearly', async t => {
  const root = await server(t, (req, res) => {
    if (req.url === '/gzip') { res.writeHead(200, { 'content-encoding': 'gzip' }); res.end(gzipSync('hello').subarray(0, 5)); return }
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }); res.end(Buffer.from([255]))
  })
  await assert.rejects(invoke(`${root}/gzip`))
  await assert.rejects(invoke(root), { code: 'WEB_FETCH_ENCODING' })
})

test('Search parser accepts JSON and SSE, joins text blocks and rejects service errors', () => {
  const result = { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'first source' }, { type: 'text', text: 'second source' }] } }
  assert.equal(searchContent(JSON.stringify(result)), 'first source\n\nsecond source')
  const notification = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: {} })
  assert.equal(searchContent(`data: ${notification}\n\nevent: message\ndata: ${JSON.stringify(result)}\n\n`), 'first source\n\nsecond source')
  assert.throws(() => searchContent('{broken'), { code: 'WEB_SEARCH_RESPONSE_INVALID' })
  assert.throws(() => searchContent(JSON.stringify({ id: 1, error: {} })), { code: 'WEB_SEARCH_FAILED' })
  assert.throws(() => searchContent(JSON.stringify({ id: 1, result: { isError: true } })), { code: 'WEB_SEARCH_FAILED' })
  assert.throws(() => searchContent(JSON.stringify({ id: 1, result: {} })), { code: 'WEB_SEARCH_RESPONSE_INVALID' })
})

test('Web schemas reject unknown fields and out-of-range input before network access', async () => {
  for (const args of [{ unexpected: true }, { timeout: 121 }, { format: 'pdf' }]) {
    await assert.rejects(invoke('http://127.0.0.1', args), { code: 'CAPABILITY_ARGUMENT_INVALID' })
  }
})

test('Configured web policies admit both web tools while restricted network policies deny them', () => {
  const config = parse(readFileSync(new URL('../config/lens.example.jsonc', import.meta.url), 'utf8'))
  for (const [capabilityId, args] of [['web_search', { query: 'documentation' }], ['web_fetch', { url: 'https://example.com' }]]) {
    const effect = registry.effect(capabilityId, args)
    assert.equal(decidePolicy(config.policyPresets.Write.capabilities[capabilityId], effect).state, 'QUEUED')
    assert.throws(() => decidePolicy('read_only', effect), { code: 'POLICY_DENIED' })
    assert.throws(() => decidePolicy('workspace_write', effect), { code: 'POLICY_DENIED' })
  }
})

test('HTTP 200 login, challenge and script-shell pages report unusable content explicitly', async t => {
  const cases = [
    ['<html><head><title>Sign in</title></head><body><form><input type="password"></form></body></html>', 'requires_auth'],
    ['<html><head><title>Just a moment...</title></head><body><div class="cf-chl-container">Check</div></body></html>', 'blocked'],
    ['<html><head><title>Application</title></head><body><div id="root"></div><script src="app.js"></script></body></html>', 'requires_render'],
    ['<html><body></body></html>', 'empty']
  ]
  const root = await server(t, (req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(cases[Number(req.url.slice(1))][0]) })
  for (const [index, [, status]] of cases.entries()) {
    const result = await invoke(`${root}/${index}`)
    assert.equal(result.outcome, 'failed')
    assert.equal(result.content.status, status)
    assert.equal(result.errorCode, `WEB_FETCH_${status.toUpperCase()}`)
  }
})

test('main content is extracted and complete long text stays in a readable artifact', async t => {
  const text = '正文'.repeat(9000)
  const root = await server(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end(`<html><nav>unrelated navigation</nav><main><h1>Guide</h1><p>${text}</p></main><footer>unrelated footer</footer></html>`)
  })
  const result = await invoke(root)
  assert.equal(result.content.status, 'ok')
  assert.equal(result.content.content_complete, false)
  assert.ok(result.content.content.length <= 12000)
  assert.ok(!result.content.content.includes('unrelated'))
  assert.equal(result.artifacts[0].name, 'page-content')
  assert.ok(result.artifacts[0].bytes.toString('utf8').includes(text))
  assert.ok(result.content.continuation.includes('artifact_read'))
})
