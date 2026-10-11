import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import { URL } from 'node:url'
import { KernelAdapter, kernelCapabilities } from '../src/runtime/kernel-capabilities.ts'
import { CapabilityRegistry } from '../src/runtime/capabilities.ts'
import { adapterTarget } from '../src/runtime/manifests.ts'

const { AbortController, AbortSignal, setTimeout, clearTimeout } = globalThis
const registry = new CapabilityRegistry(adapterTarget('node'))
const kernel = new KernelAdapter(undefined, registry, {}, () => {}, async () => {}, async () => {})
for (const item of kernelCapabilities(kernel)) registry.register(item)
const invoke = (capabilityId, args = {}, signal = AbortSignal.timeout(3000)) => registry.execute({
  callId: 'time-test', capabilityId, arguments: args, projectId: 'test', agentId: null,
  workspaceId: 'test', workspacePaths: [], signal
})

test('System time returns one instant in Unix milliseconds, UTC and local offset format', async () => {
  const before = Date.now()
  const value = (await invoke('get_system_time')).content.structured_content
  assert.ok(value.unix_ms >= before && value.unix_ms <= Date.now())
  assert.match(value.utc, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u)
  assert.match(value.local, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/u)
  assert.equal(Date.parse(value.utc), Math.floor(value.unix_ms / 1000) * 1000)
  assert.equal(Date.parse(value.local), Date.parse(value.utc))
})

test('Local formatting handles UTC, positive offset and fractional negative offset', () => {
  const source = new URL('../src/runtime/time.ts', import.meta.url).href
  for (const [zone, local] of [['UTC', '2026-10-11T04:30:00+00:00'], ['Asia/Shanghai', '2026-10-11T12:30:00+08:00'], ['America/St_Johns', '2026-10-11T02:00:00-02:30']]) {
    const code = `import {systemTime} from ${JSON.stringify(source)}; Date.now=()=>Date.parse('2026-10-11T04:30:00.123Z'); console.log(JSON.stringify(systemTime()))`
    const value = JSON.parse(execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], { env: { ...process.env, TZ: zone }, encoding: 'utf8' }))
    assert.equal(value.utc, '2026-10-11T04:30:00Z')
    assert.equal(value.local, local)
    assert.equal(value.unix_ms, Date.parse('2026-10-11T04:30:00.123Z'))
  }
})

test('Sleep remains pending for its duration and returns actual start and end timestamps', async () => {
  const before = Date.now()
  let completed = false
  const waiting = invoke('sleep_milliseconds', { milliseconds: 50 }).then(result => { completed = true; return result })
  assert.equal(completed, false)
  const result = (await waiting).content.structured_content
  assert.ok(result.started_at_unix_ms >= before)
  assert.ok(result.ended_at_unix_ms - result.started_at_unix_ms >= 48)
  assert.ok(result.ended_at_unix_ms <= Date.now())
  const zero = (await invoke('sleep_milliseconds', { milliseconds: 0 })).content.structured_content
  assert.ok(zero.ended_at_unix_ms >= zero.started_at_unix_ms)
})

test('Sleep rejects cancellation before starting and during the wait', async () => {
  const stopped = new AbortController()
  stopped.abort(new Error('stopped'))
  await assert.rejects(invoke('sleep_milliseconds', { milliseconds: 0 }, stopped.signal), { message: 'stopped' })
  const controller = new AbortController()
  const waiting = invoke('sleep_milliseconds', { milliseconds: 2000 }, controller.signal)
  const timer = setTimeout(() => controller.abort(), 10)
  try { await assert.rejects(waiting, { name: 'AbortError' }) }
  finally { clearTimeout(timer) }
})

test('Time schemas reject extra properties, missing duration and unsupported duration values', async () => {
  await assert.rejects(invoke('get_system_time', { unexpected: true }), { code: 'CAPABILITY_ARGUMENT_INVALID' })
  for (const args of [{}, { milliseconds: -1 }, { milliseconds: 0.5 }, { milliseconds: 2147483648 }]) {
    await assert.rejects(invoke('sleep_milliseconds', args), { code: 'CAPABILITY_ARGUMENT_INVALID' })
  }
})
