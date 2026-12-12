import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, URL } from 'node:url'
import { promisify } from 'node:util'
import { initializeConfig } from '../src/entry/init.ts'
import { ConfigRuntime } from '../src/config/runtime.ts'

const execute = promisify(execFile)
const entry = fileURLToPath(new URL('../src/entry/node.ts', import.meta.url))
const loader = import.meta.resolve('tsx')
const template = await readFile(new URL('../config/lens.example.jsonc', import.meta.url), 'utf8')

async function directory(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'lens-cli-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

async function cli(root, args) {
  try {
    return { code: 0, ...await execute(process.execPath, ['--import', loader, entry, ...args], { cwd: root, windowsHide: true, timeout: 15000 }) }
  } catch (error) {
    if (typeof error.code !== 'number') throw error
    return { code: error.code, stdout: error.stdout, stderr: error.stderr }
  }
}

test('init creates the bundled valid configuration at the default installation location', async t => {
  const root = await directory(t)
  const result = await initializeConfig(root)
  assert.deepEqual(result, { status: 'created', path: join(root, 'config', 'lens.jsonc') })
  assert.equal(await readFile(result.path, 'utf8'), template)
  const validation = new ConfigRuntime(root).validate(await readFile(result.path, 'utf8'))
  assert.equal(validation.valid, true)
  assert.deepEqual(validation.warnings, [])
  if (process.platform !== 'win32') assert.equal((await lstat(result.path)).mode & 0o777, 0o600)
  assert.deepEqual(await readdir(root), ['config'], 'initialization must not start the runtime')
})

test('upgrades a legacy configuration on read and rejects its retired section on write', async t => {
  const root = await directory(t)
  const runtime = new ConfigRuntime(root, 'existing.jsonc')
  const config = runtime.parse(template)
  config.roles.agent.capabilities.push('lsp_request')
  config.policyPresets.Write.capabilities.lsp_request = 'ask'
  const source = JSON.stringify({ ...config, lspServers: { retired: { command: 'unused' } } })
  await writeFile(runtime.path, source)
  const loaded = await runtime.load()
  assert.equal('lspServers' in loaded.config, false)
  assert.equal(loaded.config.roles.agent.capabilities.includes('lsp_request'), false)
  assert.equal('lsp_request' in loaded.config.policyPresets.Write.capabilities, false)
  assert.equal(runtime.document().content, source)
  assert.equal(runtime.validate(source).valid, false)
  await assert.rejects(runtime.replace(source, loaded.fileDigest), { code: 'CONFIG_INVALID' })
  assert.equal(await readFile(runtime.path, 'utf8'), source)
  await runtime.replace(JSON.stringify(loaded.config), loaded.fileDigest)
  assert.equal(runtime.validate(runtime.document().content).valid, true)
})

test('init preserves an existing invalid or read-only configuration without reading its contents', async t => {
  const root = await directory(t)
  const path = join(root, 'existing.jsonc')
  const source = '// administrator-owned incomplete configuration\n{'
  await writeFile(path, source)
  await chmod(path, 0o444)
  const before = await lstat(path)
  try {
    assert.deepEqual(await initializeConfig(root, 'existing.jsonc'), { status: 'already_exists', path })
    assert.equal(await readFile(path, 'utf8'), source)
    assert.equal((await lstat(path)).mode, before.mode)
  } finally {
    await chmod(path, 0o600)
  }
})

test('concurrent initialization creates once and never replaces the winning file', async t => {
  const root = await directory(t)
  const results = await Promise.all(Array.from({ length: 6 }, () => initializeConfig(root)))
  assert.equal(results.filter(result => result.status === 'created').length, 1)
  assert.equal(results.filter(result => result.status === 'already_exists').length, 5)
  assert.equal(await readFile(join(root, 'config', 'lens.jsonc'), 'utf8'), template)
})

test('init resolves relative and absolute selections exactly like ConfigRuntime', async t => {
  const root = await directory(t)
  const elsewhere = await directory(t)
  for (const selected of ['custom settings/model.jsonc', join(elsewhere, 'selected.jsonc')]) {
    const expected = new ConfigRuntime(root, selected).path
    assert.deepEqual(await initializeConfig(root, selected), { status: 'created', path: expected })
    assert.equal(await readFile(expected, 'utf8'), template)
  }
  await assert.rejects(lstat(join(root, 'config', 'lens.jsonc')), { code: 'ENOENT' })
})

test('init rejects directory targets and invalid parents without writing a configuration', async t => {
  const root = await directory(t)
  await mkdir(join(root, 'directory'))
  await assert.rejects(initializeConfig(root, 'directory'), { code: 'CONFIG_TARGET_INVALID' })
  await writeFile(join(root, 'parent'), 'preserve')
  await assert.rejects(initializeConfig(root, 'parent/config.jsonc'), error => ['ENOTDIR', 'EEXIST'].includes(error.code))
  assert.equal(await readFile(join(root, 'parent'), 'utf8'), 'preserve')
  assert.deepEqual(await readdir(join(root, 'directory')), [])
})

test('CLI help does not initialize configuration or launch components', async t => {
  const root = await directory(t)
  for (const args of [['--help'], ['-h'], ['init', '--help']]) {
    const result = await cli(root, args)
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stdout, /lens-core init/)
    assert.doesNotMatch(result.stdout, /listening at/)
    assert.equal(result.stderr, '')
  }
  assert.deepEqual(await readdir(root), [])
})

test('CLI rejects unsupported commands, unknown options and missing or empty configuration targets', async t => {
  const root = await directory(t)
  for (const args of [['start'], ['init', 'extra'], ['--unknown'], ['init', '--config'], ['init', '--config', '']]) {
    const result = await cli(root, args)
    assert.notEqual(result.code, 0, JSON.stringify(args))
    assert.notEqual(result.stderr, '')
    assert.doesNotMatch(result.stdout, /listening at|created:/)
  }
  assert.deepEqual(await readdir(root), [])
})

test('CLI init reports creation separately from readiness and preserves a repeated selection', async t => {
  const root = await directory(t)
  const args = ['init', '--config', 'selected/config.jsonc']
  const first = await cli(root, args)
  assert.equal(first.code, 0, first.stderr)
  assert.match(first.stdout, /^created:/)
  assert.match(first.stdout, /connections have not been tested/)
  const selected = join(root, 'selected', 'config.jsonc')
  assert.equal(await readFile(selected, 'utf8'), template)
  const second = await cli(root, args)
  assert.equal(second.code, 0, second.stderr)
  assert.match(second.stdout, /^already_exists:/)
  await assert.rejects(lstat(join(root, 'config', 'lens.jsonc')), { code: 'ENOENT' })
})

test('CLI missing configuration gives an initialization action without starting the runtime', async t => {
  const root = await directory(t)
  const result = await cli(root, [])
  assert.notEqual(result.code, 0)
  assert.match(result.stderr, /CONFIG_INVALID.*lens-core init/)
  assert.deepEqual(await readdir(root), [])
})

test('CLI custom configuration keeps syntax offsets and schema field diagnostics', async t => {
  const root = await directory(t)
  const selected = join(root, 'selected.jsonc')
  await writeFile(selected, '{')
  const syntax = await cli(root, ['--config', 'selected.jsonc'])
  assert.notEqual(syntax.code, 0)
  assert.match(syntax.stderr, /CONFIG_INVALID/)
  assert.match(syntax.stderr, /"kind":"parse","offset":/)
  assert.doesNotMatch(syntax.stderr, /lens-core init/)
  await writeFile(selected, '{"listen":{"host":"localhost","port":0}}')
  const schema = await cli(root, ['--config', 'selected.jsonc'])
  assert.notEqual(schema.code, 0)
  assert.match(schema.stderr, /"path":"\/listen\/port"/)
  assert.doesNotMatch(schema.stderr, /lens-core init/)
  assert.deepEqual(await readdir(root), ['selected.jsonc'])
})
