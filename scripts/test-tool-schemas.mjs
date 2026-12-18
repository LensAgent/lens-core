import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ExecutorRouter } from '../src/adapters/executor-router.ts'
import { CapabilityRegistry } from '../src/runtime/capabilities.ts'
import { adapterTarget, capabilityManifest } from '../src/runtime/manifests.ts'
import { executorInputs, kernelInputs, routedExecutorInputs } from '../src/runtime/tool-inputs.ts'
import { executorOutputs } from '../src/runtime/tool-outputs.ts'
import { structuredOutput } from '../src/runtime/tool-schema.ts'

function tool(inputSchema, outputSchema, execute) {
  const registry = new CapabilityRegistry(adapterTarget('node'))
  const definition = { id: 'fixture_tool', title: 'Fixture', description: 'Exercise the tool contract.',
    adapterId: 'fixture', effect: 'read_only', loadMode: 'eager', outputLimitBytes: 1000, inputSchema,
    ...(outputSchema === undefined ? {} : { outputSchema }) }
  registry.register({ definition, manifest: capabilityManifest(definition), claims: () => [],
    adapter: { id: 'fixture', execute } })
  return args => registry.execute({ capabilityId: definition.id, arguments: args })
}

test('Registry unwraps explicit framing once and preserves unframed content and metadata', async () => {
  const content = { structured_content: { value: 7 }, text: 'Business data' }
  const metadata = { capture: 'complete', artifacts: [], artifactReferences: ['artifact-fixture'] }
  let output = structuredOutput(content, metadata)
  const invoke = tool({}, { type: 'object' }, async () => output)
  assert.deepEqual(await invoke({}), { ...metadata, content })
  output = { ...metadata, content: { text: 'MCP text', structured_content: { value: 7 }, resource_links: [] } }
  assert.deepEqual(await invoke({}), output)
})

test('Registry reports invalid successful output and preserves explicit tool failures', async () => {
  let output = structuredOutput({ value: 'wrong' })
  const invoke = tool({}, { type: 'object', required: ['value'], properties: { value: { type: 'number' } } }, async () => output)
  await assert.rejects(invoke({}), error => {
    assert.equal(error.code, 'RESULT_NORMALIZATION_FAILED')
    assert.equal(error.details.capability_id, 'fixture_tool')
    assert.equal(error.details.phase, 'output')
    assert.ok(error.details.issues.some(issue => issue.path === '/content/structured_content/value' && issue.keyword === 'type'))
    return true
  })
  output = { content: {}, contentFormat: 'structured' }
  await assert.rejects(invoke({}), { code: 'RESULT_NORMALIZATION_FAILED' })
  output = structuredOutput({ message: 'Tool failed.' }, { outcome: 'failed', errorCode: 'FIXTURE_FAILED' })
  assert.deepEqual(await invoke({}), { content: { message: 'Tool failed.' }, outcome: 'failed', errorCode: 'FIXTURE_FAILED' })
})

test('search outputs retain gitignore status through Registry validation', async () => {
  for (const name of ['glob', 'grep']) {
    const result = { matches: [], truncation_reasons: [], ...(name === 'grep' ? { output_mode: 'content' } : {}), count: 0, truncated: false, gitignore_status: 'not_applicable', gitignore_path_ignored: false }
    const invoke = tool({}, executorOutputs[name], async () => structuredOutput(result))
    assert.deepEqual((await invoke({})).content, result)
    result.gitignore_status = 'unexpected'
    await assert.rejects(invoke({}), { code: 'RESULT_NORMALIZATION_FAILED' })
  }
})

test('list_workspaces preserves named Executor IDs through Registry validation', async () => {
  const workspaces = ['local', 'remote', 'named-executor'].map((executor_id, index) => ({
    id: `workspace-${index}`, project_id: 'project', name: executor_id, paths: [],
    executor_id, is_default: index === 0, revision: 0
  }))
  const router = new ExecutorRouter({ listWorkspaces: () => workspaces }, {})
  const registry = new CapabilityRegistry(adapterTarget('node'))
  registry.register(router.capabilities().find(entry => entry.definition.id === 'list_workspaces'))
  const invoke = () => registry.execute({ capabilityId: 'list_workspaces', projectId: 'project', arguments: {} })
  assert.deepEqual((await invoke()).content, { workspaces })
  workspaces[2].executor_id = ''
  await assert.rejects(invoke(), error => {
    assert.equal(error.code, 'RESULT_NORMALIZATION_FAILED')
    assert.ok(error.details.issues.some(issue => issue.path === '/content/structured_content/workspaces/2/executor_id' && issue.keyword === 'minLength'))
    return true
  })
})

const inputCases = [
  { name: 'patch_file takes one patch with embedded file paths', schema: executorInputs.patch_file,
    accepted: [{ patch: '*** Begin Patch\n*** Add File: hello.txt\n+hello\n*** End Patch' }],
    rejected: [{ path: 'hello.txt', patch: '@@\n-before\n+after' }, { patch: '' }] },
  { name: 'terminal scripts select a Shell by executable path and take no separate arguments', schema: executorInputs.terminal_command_run,
    accepted: [{ command: 'node', shell_executable_path: '/bin/sh', tty: true, execution_limit_ms: 86400000, output_limit_bytes: 1073741824 }, { command: 'pwd', shell_executable_path: '/bin/sh' }],
    rejected: [{ command: 'pwd' }, { command: 'git', args: ['status'] }, { command: 'pwd', shell_executable_path: '/bin/sh', execution_limit_ms: 86400001 },
      { command: 'pwd', shell_executable_path: '/bin/sh', output_limit_bytes: 1073741825 }, { command: 'pwd', session_id: 'live' }, { stdin: 'hello' }, { launch_call_id: 'original', cwd: '.' },
      { command: 'pwd', shell_id: 'sh:0123456789abcdef0123' }, { command: 'pwd', shell_executable_path: '/bin/sh', args: ['extra'] }] },
  { name: 'terminal input has one action and explicit dimensions for resize', schema: executorInputs.terminal_interact,
    accepted: [{ input: 'hello', view: 'stream', compact: false }, { keys: ['Ctrl+C'] }, { action: 'resize', columns: 128, rows: 48 },
      { mouse: { action: 'click', column: 12, row: 5 }, view: 'screenshot', scale: 0.5 }].map(args => ({ terminal_id: 'terminal_550e8400-e29b-41d4-a716-446655440000', ...args })),
    rejected: [{}, { input: 'x', action: 'kill' }, { action: 'resize' }, { input: 'x', rows: 1 }, { input: 'x', view: 'screen', compact: true }]
      .map(args => ({ terminal_id: 'terminal_550e8400-e29b-41d4-a716-446655440000', ...args })) },
  { name: 'routed read_file retains line and byte offset exclusion', schema: routedExecutorInputs.read_file,
    accepted: [{ path: 'notes.txt', source_workspace_id: 'source', start_line: 2, offset: 0 },
      { path: 'notes.txt', source_workspace_id: 'source', offset: 4 }],
    rejected: [{ path: 'notes.txt', source_workspace_id: 'source', start_line: 2, offset: 4 }] },
  { name: 'edit_file distinguishes modes while allowing empty file and replacement content', schema: executorInputs.edit_file,
    accepted: [{ path: 'notes.txt', operation: 'create', content: '' }, { path: 'notes.txt', operation: 'rewrite', content: '' },
      { path: 'notes.txt', operation: 'edit', edits: [{ old_string: 'remove', new_string: '' }] }],
    rejected: [{ path: 'notes.txt', operation: 'edit', content: 'unexpected', edits: [{ old_string: 'old', new_string: 'new' }] },
      { path: 'notes.txt', operation: 'edit', edits: [] }, { path: 'notes.txt', operation: 'create' },
      { path: 'notes.txt', operation: 'rewrite', content: '', edits: [{ old_string: 'old', new_string: 'new' }] }] },
  { name: 'ask_user requires choices when freeform answers are disabled', schema: kernelInputs.ask_user,
    accepted: [{ question: 'Choose a direction.' },
      { question: 'Choose a direction.', allow_freeform: false, options: [{ label: 'Continue', value: 'continue' }] }],
    rejected: [{ question: 'Choose a direction.', allow_freeform: false },
      { question: 'Choose a direction.', allow_freeform: false, options: [] }] },
  { name: 'subagent_create requires initial input without a fork and limits focus to compact forks', schema: kernelInputs.subagent_create,
    accepted: [{ name: 'child', forkContext: 'none', initialPrompt: 'Inspect the module.' },
      { name: 'child', forkContext: 'none', message: 'Inspect the module.' },
      { name: 'child', forkContext: 'compact', focus: 'Preserve constraints.' }],
    rejected: [{ name: 'child', forkContext: 'none' }, { name: 'child', forkContext: 'full', focus: 'Unused focus.' }] },
  { name: 'slash_command requires a command when focus is supplied', schema: kernelInputs.slash_command,
    accepted: [{}, { command: 'compact', focus: 'Preserve constraints.' }],
    rejected: [{ focus: 'Unused focus.' }] }
]

for (const { name, schema, accepted, rejected } of inputCases) {
  test(name, async () => {
    const received = []
    const invoke = tool(schema, undefined, async invocation => {
      received.push(invocation.arguments)
      return { content: invocation.arguments }
    })
    for (const args of accepted) assert.deepEqual((await invoke(args)).content, args)
    for (const args of rejected) await assert.rejects(invoke(args), { code: 'CAPABILITY_ARGUMENT_INVALID' })
    assert.deepEqual(received, accepted, 'Invalid arguments must never reach the adapter.')
  })
}
