import { JsonObject, StringEnum, ToolObject, Type } from './tool-schema.js'
import type { Json } from '../core/domain.js'
import type { TObject, TProperties } from '@sinclair/typebox'

const identifier = (description: string) => Type.String({ minLength: 1, description })
const offset = Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER,
  description: 'Zero-based UTF-8 byte offset. Omit to start at byte 0.' }))
const rangeLimit = Type.Optional(Type.Integer({ minimum: 4, maximum: 3000,
  description: 'Maximum UTF-8 bytes to return. Omit for 2000 bytes.' }))
const matchLimit = Type.Optional(Type.Integer({ minimum: 1, maximum: 10,
  description: 'Maximum matches to return. Omit for 10 matches.' }))
const workspacePath = identifier('Absolute path or path relative to the first Workspace root; Workspace access rules apply.')
const searchPath = Type.Optional(Type.String({ minLength: 1,
  description: 'Directory to search. Absolute or relative to the first Workspace root; omit for that root.' }))
const maxResults = Type.Optional(Type.Integer({ minimum: 1, maximum: 10000,
  description: 'Maximum results to return. Omit for 1000 results.' }))
const includeHidden = Type.Optional(Type.Boolean({ description: 'Include hidden entries. Omit for false.' }))

const waitTimeout = Type.Optional(Type.Integer({ minimum: Number.MIN_SAFE_INTEGER, maximum: 2147483647, default: 0,
  description: 'Omit or use zero or a negative integer to wait indefinitely. A positive deadline ends this wait and returns available results. Targets keep running.' }))

export const kernelInputs = {
  history_search: ToolObject({
    query: Type.Optional(identifier('Literal case-sensitive text, at most 256 UTF-8 bytes. Omit to list visible history.')),
    agent_id: Type.Optional(identifier('Restrict to this Agent in the current Project, including a subagent.')),
    session_id: Type.Optional(identifier('Restrict to this Session in the current Project.')),
    task_id: Type.Optional(identifier('Restrict to this Task in the current Project.')),
    after_context_item_id: Type.Optional(identifier('Continue from next_after_context_item_id returned by the previous page; keep the same filters.')),
    after_ordinal: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER,
      description: 'Exclusive ordinal lower bound applied separately to each Agent. Omit for no ordinal filter.' })),
    limit: matchLimit
  }),
  history_read: ToolObject({
    context_item_id: identifier('Visible context item ID returned by history_search in the current Project.'),
    offset, limit: rangeLimit,
    digest: Type.Optional(identifier('Digest from the previous page; rejects reading if the history item changed.'))
  }),
  artifact_read: ToolObject({
    artifact_id: identifier('Artifact ID referenced by the current Agent\'s visible history.'),
    offset, limit: rangeLimit,
    sha256: Type.Optional(identifier('Expected SHA-256 from the previous page; rejects a different Artifact body.'))
  }),
  artifact_search: ToolObject({
    artifact_id: identifier('Artifact ID referenced by the current Agent\'s visible history.'),
    query: identifier('Literal case-sensitive search text, at most 256 UTF-8 bytes.'),
    offset, limit: matchLimit,
    sha256: Type.Optional(identifier('Expected SHA-256 from the previous page; rejects a different Artifact body.'))
  }),
  wait_tools: ToolObject({
    call_ids: Type.Array(identifier('Call ID'), { minItems: 1, uniqueItems: true }),
    mode: Type.Optional(StringEnum(['any', 'all'])),
    timeout_ms: waitTimeout
  }),
  cancel_tool: ToolObject({ call_ids: Type.Array(identifier('Call ID'), { minItems: 1, uniqueItems: true }) }),
  get_tool_result: ToolObject({ call_id: identifier('Call ID') }),
  capability_search: ToolObject({ query: identifier('Search terms for capabilities assigned to the current Agent. Results do not load tools.') }),
  capability_load: ToolObject({ capability_ids: Type.Array(identifier('Assigned capability ID.'), { minItems: 1, uniqueItems: true }) }),
  skill: ToolObject({ name: Type.Optional(identifier('Exact name from the available Skill list. Omit to list Skills.')) }),
  get_system_time: ToolObject({}),
  sleep_milliseconds: ToolObject({ milliseconds: Type.Integer({ minimum: 0, maximum: 2147483647,
    description: 'Fixed duration in milliseconds. Zero returns immediately; cancellation ends the wait early.' }) }),
  programmatic_tool_run: ToolObject({
    program: Type.String({ minLength: 1, maxLength: 262144,
      description: 'JavaScript or TypeScript source with top-level await, at most 262144 UTF-8 bytes. Call loaded tools through tools.<id>(arguments) and return selected data.' }),
    language: Type.Optional(StringEnum(['javascript', 'typescript'], { description: 'Source language. Omit for javascript.' })),
    capabilityIds: Type.Optional(Type.Array(identifier('Capability ID in the current frozen model attempt.'), { uniqueItems: true,
      description: 'Capabilities exposed to this program. Omit for all frozen loaded tools except programmatic_tool_run; an empty array exposes none.' }))
  }),
  system_echo: Type.Unsafe<Record<string, Json>>({ ...JsonObject,
    description: 'Arbitrary JSON object to return unchanged.' }),
  todo_read: ToolObject({}),
  todo_update: ToolObject({ items: Type.Array(ToolObject({
    content: identifier('Checklist item describing the user goal, a constraint, a step, or progress.'),
    status: StringEnum(['pending', 'in_progress', 'completed', 'cancelled', 'defered', 'blocked'], { description: 'Current execution status of this item.' })
  }), { description: 'Replace the complete checklist. An empty array clears it.' }) }),
  ask_user: ToolObject({
    question: identifier('Self-contained question shown to the user.'),
    options: Type.Optional(Type.Array(ToolObject({
      label: identifier('User-visible option label.'),
      value: identifier('Value returned when this option is selected.'),
      description: Type.Optional(Type.String({ description: 'Optional explanation of this choice.' }))
    }), { maxItems: 100, description: 'Suggested choices, in display order. Omit for no suggested choices.' })),
    allow_freeform: Type.Optional(Type.Boolean({ description: 'Allow a text answer in addition to choices. Omit for true. False requires at least one option.' })),
    multi_select: Type.Optional(Type.Boolean({ description: 'Allow selecting several choices. Omit for false.' }))
  }, { allOf: [{ if: { properties: { allow_freeform: { const: false } }, required: ['allow_freeform'] },
    then: { required: ['options'], properties: { options: { minItems: 1 } } } }] }),
  subagent_interrupt: ToolObject({ agent_id: identifier('Direct child Agent ID'), cancel_background: Type.Optional(Type.Boolean()) }),
  subagent_create: ToolObject({
    name: identifier('Display name for the child Agent in the current Task.'),
    forkContext: StringEnum(['full', 'compact', 'none'], {
      description: 'full copies current Working Context as history; compact summarizes it; none starts without inherited history and requires initialPrompt or message.' }),
    model: Type.Optional(identifier('Configured provider/model reference. Omit to use the configured subagent model.')),
    modelReasoningEffort: Type.Optional(identifier('Configured reasoning effort for the selected model. Omit to use its configured effort.')),
    initialPrompt: Type.Optional(identifier('Initial instructions for the child Agent.')),
    focus: Type.Optional(identifier('Details to emphasize when forkContext is compact.')),
    message: Type.Optional(identifier('Initial user message that starts work in the child Agent.'))
  }, { allOf: [
    { if: { required: ['focus'] }, then: { properties: { forkContext: { const: 'compact' } } } },
    { if: { properties: { forkContext: { const: 'none' } }, required: ['forkContext'] },
      then: { anyOf: [{ required: ['initialPrompt'] }, { required: ['message'] }] } }
  ] }),
  agents_send_messages: ToolObject({
    agent_ids: Type.Array(Type.String({ pattern: '^agent_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$',
      description: 'Recipient Agent ID in agent_<UUID> form, returned by list_agents or subagent_create.' }), {
      minItems: 1, uniqueItems: true,
      description: 'Explicit recipients of this one message. Wakes idle recipients across authorized Sessions and Projects.' }),
    content: identifier('One message to copy to every recipient. Use separate tool calls for different messages.')
  }),
  list_agents: ToolObject({
    session_id: Type.Optional(identifier('Session ID in the current Harness. Omit for the calling Agent\'s Session.'))
  }),
  list_sessions: ToolObject({}),
  wait_agents: ToolObject({
    agent_ids: Type.Array(identifier('Agent ID in an authorized Session.'), { minItems: 1, uniqueItems: true }),
    mode: Type.Optional(StringEnum(['any', 'all'])),
    event: Type.Optional(StringEnum(['message', 'result', 'both'])),
    cursor: Type.Optional(identifier('Resume the same targets and event filter.')),
    timeout_ms: waitTimeout
  }),
  slash_command: ToolObject({
    command: Type.Optional(identifier('Enabled command name, with or without a leading slash. Omit to list commands.')),
    focus: Type.Optional(identifier('Details to preserve when invoking compact; requires command.'))
  }, { dependencies: { focus: ['command'] } })
} as const

const patterns = Type.Array(Type.String({ minLength: 1, maxLength: 4096 }), { minItems: 1, maxItems: 128 })
const contextLines = Type.Integer({ minimum: 0, maximum: 100 })
const readRange = {
  start_line: Type.Optional(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER, description: 'One-based first line or directory entry.' })),
  max_lines: Type.Optional(Type.Integer({ minimum: 1, maximum: 10000, description: 'Lines or directory entries per page. Default 2000.' })),
  offset,
  directory_nul_delimited: Type.Optional(Type.Boolean({ description: 'Separate directory entries with NUL instead of newline.' })),
  cursor: Type.Optional(Type.String({ minLength: 1, maxLength: 512, description: 'Opaque continuation for the same path. Omit start_line, offset and directory_nul_delimited.' }))
}
const readConditions = [
  { not: { properties: { start_line: { minimum: 2 }, offset: { minimum: 1 } }, required: ['start_line', 'offset'] } },
  { if: { required: ['cursor'] }, then: { not: { anyOf: ['start_line', 'offset', 'directory_nul_delimited'].map(name => ({ required: [name] })) } } }
]

const columns = Type.Integer({ minimum: 2, maximum: 512 })
const rows = Type.Integer({ minimum: 2, maximum: 256 })
const terminalId = Type.String({ pattern: '^terminal_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' })
const terminalView = {
  view: Type.Optional(StringEnum(['raw', 'stream', 'screen', 'screenshot'], {
    description: 'Default stream. Raw preserves escapes. Screen and screenshot return the complete grid and mark all prior bytes read.' })),
  compact: Type.Optional(Type.Boolean({ description: 'Stream only. Fold progress and repeated lines. Default true.' })),
  scale: Type.Optional(Type.Number({ minimum: 0.25, maximum: 2, description: 'Screenshot scale.' })),
  max_tokens: Type.Optional(Type.Integer({ minimum: 4, maximum: 12000, description: 'Raw or stream page budget.' }))
}
const viewRules = [
  { if: { required: ['compact'] }, then: { properties: { view: { const: 'stream' } } } },
  { if: { required: ['scale'] }, then: { required: ['view'], properties: { view: { const: 'screenshot' } } } },
  { if: { required: ['view'], properties: { view: { enum: ['screen', 'screenshot'] } } },
    then: { not: { required: ['max_tokens'] } } }
]

export const executorInputs = {
  read_file: ToolObject({
    path: Type.Optional(workspacePath), ...readRange,
    files: Type.Optional(Type.Array(ToolObject({ path: workspacePath, ...readRange }, { allOf: readConditions }),
      { minItems: 1, maxItems: 128, description: 'Ordered reads sharing one byte budget. Use instead of path.' })),
    max_bytes: Type.Optional(Type.Integer({ minimum: 4, maximum: 262144, description: 'Total returned UTF-8 content bytes across all pages. Default 65536.' }))
  }, { oneOf: [{ required: ['path'], not: { required: ['files'] }, allOf: readConditions },
    { required: ['files'], not: { anyOf: ['path', ...Object.keys(readRange)].map(name => ({ required: [name] })) } }] }),
  view_image: ToolObject({ path: workspacePath }),
  edit_file: ToolObject({
    path: workspacePath,
    operation: StringEnum(['create', 'edit', 'rewrite'], { description: 'create requires a missing file; edit and rewrite require an existing regular UTF-8 file.' }),
    content: Type.Optional(Type.String({ description: 'Complete file content for create or rewrite. Empty content is valid. Omit for edit. Limited to 8 MiB of UTF-8 bytes.' })),
    edits: Type.Optional(Type.Array(ToolObject({
      old_string: identifier('Exact nonempty text to replace; must match uniquely unless replace_all is true.'),
      new_string: Type.String({ description: 'Replacement text; an empty string deletes the match.' }),
      replace_all: Type.Optional(Type.Boolean({ description: 'Replace every exact match. Omit for false.' }))
    }), { minItems: 1, maxItems: 128,
      description: 'Ordered replacements for edit. Omit for create or rewrite. Total old and new text is limited to 8 MiB of UTF-8 bytes.' }))
  }, { allOf: [{ if: { properties: { operation: { const: 'edit' } }, required: ['operation'] },
    then: { required: ['edits'], not: { required: ['content'] } },
    else: { required: ['content'], not: { required: ['edits'] } } }] }),
  patch_file: ToolObject({ patch: identifier('One multi-file patch from *** Begin Patch through *** End Patch. Put every path in its file header.') }),
  glob: ToolObject({
    pattern: Type.Union([identifier('File glob or array of globs. Match any.'), patterns]),
    exclude: Type.Optional(patterns),
    path: searchPath, include_hidden: includeHidden, include_ignored: Type.Optional(Type.Boolean({ description: 'Include files excluded by Workspace .gitignore rules. Hidden files still require include_hidden. Omit for false.' })), max_results: maxResults
  }),
  grep: ToolObject({
    pattern: identifier('Search expression; interpreted as literal text only when literal is true.'),
    path: searchPath,
    glob: Type.Optional(Type.Union([identifier('Glob or globs selecting files.'), patterns])),
    include: Type.Optional(patterns), exclude: Type.Optional(patterns),
    output_mode: Type.Optional(StringEnum(['content', 'files', 'count'])),
    context: Type.Optional(contextLines), before_context: Type.Optional(contextLines), after_context: Type.Optional(contextLines),
    multiline: Type.Optional(Type.Boolean()), invert_match: Type.Optional(Type.Boolean()), column: Type.Optional(Type.Boolean()),
    literal: Type.Optional(Type.Boolean({ description: 'Interpret pattern as literal text. Omit for false (regular expression).' })),
    case_sensitive: Type.Optional(Type.Boolean({ description: 'Match case exactly. Omit for true.' })),
    include_hidden: includeHidden, include_ignored: Type.Optional(Type.Boolean({ description: 'Include files excluded by Workspace .gitignore rules. Hidden files still require include_hidden. Omit for false.' })), max_results: maxResults,
    max_bytes_per_file: Type.Optional(Type.Integer({ minimum: 4, maximum: 10485760,
      description: 'Optional scan budget per file. Omit to scan to EOF.' }))
  }),
  list_terminals: ToolObject({}),
  terminal_command_run: ToolObject({
    command: identifier('Shell script.'),
    shell_executable_path: Type.String({ minLength: 1, maxLength: 4096, description: 'Absolute executable path from the Workspace Shell list.' }),
    cwd: Type.Optional(identifier('Working directory. Defaults to the Workspace root.')),
    env: Type.Optional(Type.Unsafe<Record<string, string>>({ type: 'object', additionalProperties: Type.String() })),
    execution_limit_ms: Type.Optional(Type.Integer({ minimum: 1, maximum: 86400000, description: 'Process lifetime, default 4 hours.' })),
    output_limit_bytes: Type.Optional(Type.Integer({ minimum: 1, maximum: 1073741824, description: 'Unread buffer, default 16 MiB.' })),
    tty: Type.Optional(Type.Boolean({ description: 'Allocate a PTY for interactive programs. Default pipe.' })),
    stdin_open: Type.Optional(Type.Boolean({ description: 'Keep piped stdin writable. TTY always accepts input.' })),
    columns: Type.Optional(columns), rows: Type.Optional(rows), ...terminalView
  }, { allOf: viewRules }),
  terminal_interact: ToolObject({
    terminal_id: terminalId,
    input: Type.Optional(Type.String({ minLength: 1, maxLength: 6000, description: 'Exact text including newline to submit. 1500 estimated tokens maximum.' })),
    paste: Type.Optional(Type.String({ minLength: 1, maxLength: 6000 })),
    keys: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 32 }), { minItems: 1, maxItems: 128 })),
    mouse: Type.Optional(ToolObject({
      action: StringEnum(['click', 'down', 'up', 'move', 'scroll_up', 'scroll_down']),
      column: Type.Integer({ minimum: 1, maximum: 512 }), row: Type.Integer({ minimum: 1, maximum: 256 }),
      button: Type.Optional(StringEnum(['left', 'middle', 'right']))
    })),
    action: Type.Optional(StringEnum(['resize', 'interrupt', 'kill', 'eof'])),
    columns: Type.Optional(columns), rows: Type.Optional(rows), ...terminalView
  }, { allOf: [...viewRules,
    { oneOf: ['input', 'paste', 'keys', 'mouse', 'action'].map(name => ({ required: [name] })) },
    { if: { required: ['action'], properties: { action: { const: 'resize' } } }, then: { required: ['columns', 'rows'] },
      else: { not: { anyOf: [{ required: ['columns'] }, { required: ['rows'] }] } } }
  ] }),
  terminal_read: ToolObject({
    terminal_id: terminalId,
    offset: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: 'Raw byte offset. Defaults to first unread byte.' })),
    ...terminalView
  }, { allOf: [...viewRules, { if: { required: ['offset'] }, then: { properties: { view: { enum: ['stream', 'raw'] } } } }] })
} as const

export const webInputs = {
  web_search: ToolObject({
    query: Type.String({ minLength: 1, maxLength: 4096, description: 'Public web search query, up to 4096 characters.' }),
    num_results: Type.Optional(Type.Integer({ minimum: 1, maximum: 50, description: 'Requested result count. Omit for 8.' }))
  }),
  web_fetch: ToolObject({
    url: identifier('Absolute HTTP(S) URL without embedded credentials.'),
    format: Type.Optional(StringEnum(['text', 'markdown', 'html'], { description: 'Output text format. Omit for markdown.' })),
    timeout: Type.Optional(Type.Number({ minimum: 0.001, maximum: 120,
      description: 'Whole-request deadline in seconds, including redirects and body reading. Omit for 30 seconds.' }))
  })
} as const

export const skillInput = ToolObject({})

export const workspaceInputs = { list_workspaces: ToolObject({}) } as const

function sourceWorkspaceInput<P extends TProperties>(schema: TObject<P>) {
  return ToolObject({ ...schema.properties,
    source_workspace_id: Type.Optional(identifier('Source Workspace ID returned by list_workspaces in the current Project. Omit for the active Workspace; the Workspace binding selects the execution endpoint.'))
  }, schema)
}

export const routedExecutorInputs = {
  read_file: sourceWorkspaceInput(executorInputs.read_file),
  view_image: sourceWorkspaceInput(executorInputs.view_image),
  glob: sourceWorkspaceInput(executorInputs.glob),
  grep: sourceWorkspaceInput(executorInputs.grep)
} as const
