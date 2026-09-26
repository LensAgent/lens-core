import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { gzipSync } from 'node:zlib'
import { test } from 'node:test'
import { McpClient } from '../src/adapters/mcp.ts'
const { AbortSignal, Buffer } = globalThis

async function server(t, handle) {
  const app = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    handle(JSON.parse(body), response)
  })
  app.listen(0, '127.0.0.1')
  await once(app, 'listening')
  t.after(() => new Promise(resolve => { app.closeAllConnections(); app.close(resolve) }))
  return `http://127.0.0.1:${app.address().port}`
}

test('MCP SSE completes on matching result without EOF and handles split UTF-8/CRLF', async t => {
  let closed
  const disconnected = new Promise(resolve => { closed = resolve })
  const endpoint = await server(t, (request, response) => {
    response.on('close', closed)
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    const bytes = Buffer.from(`: heartbeat\r\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: 'other', result: {} })}\r\n\r\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { text: '汉😀' } })}\r\n\r\n`)
    let offset = 0
    const timer = globalThis.setInterval(() => {
      if (offset < bytes.length) response.write(bytes.subarray(offset, ++offset))
      else globalThis.clearInterval(timer)
    }, 1)
    response.on('close', () => globalThis.clearInterval(timer))
  })
  const client = new McpClient('test', { endpoint, timeoutMs: 3000, outputLimitBytes: 4096 })
  assert.deepEqual(await client.request('test', {}), { text: '汉😀' })
  await disconnected
})

test('MCP JSON responses require the matching request ID', async t => {
  for (const matching of [false, true]) {
    const endpoint = await server(t, (request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ jsonrpc: '2.0', id: matching ? request.id : 'other', result: { ok: true } }))
    })
    const client = new McpClient('test', { endpoint, timeoutMs: 2000 })
    if (matching) assert.deepEqual(await client.request('test', {}), { ok: true })
    else await assert.rejects(client.request('test', {}), { code: 'MCP_PROTOCOL_ERROR' })
  }
})

test('MCP bounds decoded bytes before EOF for chunked and compressed responses', async t => {
  for (const compressed of [false, true]) {
    const endpoint = await server(t, (request, response) => {
      response.writeHead(200, { 'content-type': 'application/json', ...(compressed ? { 'content-encoding': 'gzip' } : {}) })
      const bytes = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: 'x'.repeat(4096) }))
      response.write(compressed ? gzipSync(bytes) : bytes)
      // Keep the connection open: rejecting must not depend on EOF.
    })
    const client = new McpClient('test', { endpoint, timeoutMs: 2000, outputLimitBytes: 256 })
    await assert.rejects(client.request('test', {}), { code: 'MCP_PROTOCOL_ERROR' })
  }
})

test('MCP request deadline terminates an idle SSE and pre-abort sends no request', async t => {
  let requests = 0
  const endpoint = await server(t, (_, response) => {
    requests++
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.write(': keepalive\n\n')
  })
  const client = new McpClient('test', { endpoint, timeoutMs: 80 })
  await assert.rejects(client.request('test', {}))
  const count = requests
  await assert.rejects(client.request('test', {}, AbortSignal.abort(new Error('cancelled'))), /cancelled/)
  assert.equal(requests, count)
})
