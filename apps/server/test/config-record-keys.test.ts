import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, it } from 'node:test'
import { parse } from 'jsonc-parser'
import { ConfigRuntime } from '../src/modules/config/runtime.js'

type JsonRecord = Record<string, unknown>

function exampleConfig(): JsonRecord {
  return parse(readFileSync(resolve('config/lens.example.jsonc'), 'utf8')) as JsonRecord
}

function validate(config: JsonRecord) {
  return new ConfigRuntime(resolve('config/lens.example.jsonc')).validate(JSON.stringify(config))
}

void describe('configuration record key validation', () => {
  void it('rejects invalid MCP and LSP server IDs', () => {
    const invalidMcp = validate({
      ...exampleConfig(),
      mcpServers: { 'Bad MCP ID': { endpoint: 'https://example.invalid/mcp' } }
    })
    assert.equal(invalidMcp.valid, false)
    assert.ok(invalidMcp.errors.some(({ code }) => code === 'mcp_server_id'))

    const invalidLsp = validate({
      ...exampleConfig(),
      lspServers: { 'Bad LSP ID': { command: 'typescript-language-server' } }
    })
    assert.equal(invalidLsp.valid, false)
    assert.ok(invalidLsp.errors.some(({ code }) => code === 'lsp_server_id'))
  })

  void it('rejects invalid MCP header names', () => {
    const result = validate({
      ...exampleConfig(),
      mcpServers: {
        local: {
          endpoint: 'https://example.invalid/mcp',
          headers: { 'bad header': 'secret' }
        }
      }
    })
    assert.equal(result.valid, false)
    assert.ok(result.errors.some(({ code }) => code === 'mcp_header_name'))
  })
})
