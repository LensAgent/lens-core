import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath, URL } from 'node:url'

const [executorSource, ...extra] = process.argv.slice(2)
assert.ok(executorSource && extra.length === 0, 'Usage: node scripts/check-executor-contract.mjs <Executor checkout>')
const coreRoot = fileURLToPath(new URL('../', import.meta.url))
const executorRoot = resolve(executorSource)
const protocol = root => JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')).lens?.protocols?.['core-executor-rpc']
const descriptor = root => createHash('sha256')
  .update(readFileSync(resolve(root, 'proto/executor.proto'), 'utf8').replace(/\r\n/gu, '\n'))
  .digest('hex')

const coreProtocol = protocol(coreRoot)
const executorProtocol = protocol(executorRoot)
assert.ok(Number.isSafeInteger(coreProtocol) && coreProtocol > 0, 'Core must declare a positive Executor RPC protocol')
assert.ok(Number.isSafeInteger(executorProtocol) && executorProtocol > 0, 'Executor must declare a positive RPC protocol')
assert.equal(executorProtocol, coreProtocol, 'Core and Executor RPC protocol versions differ')
const coreDigest = descriptor(coreRoot)
assert.equal(descriptor(executorRoot), coreDigest, 'Core and Executor protocol descriptors differ')
console.log(`Executor RPC ${coreProtocol}; normalized descriptor SHA-256 ${coreDigest}`)
