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
  capability_search: ToolObject({ query: identifier('Search terms for capabilities assigned to the current Agent. All matches are loaded.') }),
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
  todo: ToolObject({ items: Type.Optional(Type.Array(ToolObject({
    content: identifier('Checklist item describing the user goal, a constraint, a step, or progress.'),
    status: StringEnum(['pending', 'in_progress', 'completed'], { description: 'Current execution status of this item.' })
  }), { description: 'Replace the complete checklist. Omit to read it; an empty array clears it.' })) }),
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
      description: 'Explicit recipients of this one message. Same-Session recipients are woken; recipients in other Sessions or Projects must already be active.' }),
    content: identifier('One message to copy to every recipient. Use separate tool calls for different messages.')
  }),
  list_agents: ToolObject({
    session_id: Type.Optional(identifier('Session ID in the current Harness. Omit for the calling Agent\'s Session.'))
  }),
  list_sessions: ToolObject({}),
  subagent_wait: ToolObject({
    target_agent_id: identifier('Agent ID in the same Session whose next message or terminal state is awaited.'),
    after_message_id: Type.Optional(identifier('Message cursor returned by the previous wait; returns only newer messages.')),
    timeout_ms: Type.Optional(Type.Integer({ minimum: 1, maximum: 120000,
      description: 'Maximum wait in milliseconds. Omit for 30000 ms.' }))
  }),
  slash_command: ToolObject({
    command: Type.Optional(identifier('Enabled command name, with or without a leading slash. Omit to list commands.')),
    focus: Type.Optional(identifier('Details to preserve when invoking compact; requires command.'))
  }, { dependencies: { focus: ['command'] } })
} as const

export const executorInputs = {
  read_pdf: ToolObject({
    path: workspacePath,
    extract_tables: Type.Optional(Type.Boolean({ description: 'Infer regular tables from text coordinates. No OCR, merged cells or cross-page joining. Verify heuristic rows against the PDF; absence is inconclusive. Omit for false. Table JSON shares max_chars budget with page text.' })),
    start_page: Type.Optional(Type.Integer({ minimum: 1, maximum: 2000, description: 'One-based first page. Omit for 1.' })),
    end_page: Type.Optional(Type.Integer({ minimum: 1, maximum: 2000, description: 'Inclusive last page. Omit for start_page + 9, capped at 2000. At most 20 pages per request.' })),
    max_chars: Type.Optional(Type.Integer({ minimum: 100, maximum: 200000, description: 'Maximum returned UTF-16 code units. Omit for 60000.' }))
  }),
  read_file: ToolObject({
    path: workspacePath,
    start_line: Type.Optional(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER,
      description: 'One-based first line or directory entry. Omit for 1; values above 1 require offset to be omitted or zero.' })),
    max_lines: Type.Optional(Type.Integer({ minimum: 1, maximum: 10000,
      description: 'Maximum lines or directory entries to return. Omit for 2000.' })),
    max_bytes: Type.Optional(Type.Integer({ minimum: 4, maximum: 262144,
      description: 'Maximum UTF-8 bytes to return. Omit for 65536 bytes.' })),
    offset,
    directory_nul_delimited: Type.Optional(Type.Boolean({ description: 'For a directory, separate names with NUL bytes so names can contain newlines. Continuation requires directory_digest.' })),
    directory_digest: Type.Optional(Type.String({ pattern: '^[0-9a-f]{64}$', description: 'Digest returned by a previous NUL-delimited directory page.' }))
  }, { not: { properties: { start_line: { minimum: 2 }, offset: { minimum: 1 } }, required: ['start_line', 'offset'] } }),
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
  patch_file: ToolObject({ path: workspacePath, patch: identifier('Contextual update hunks beginning with @@. Preserve whitespace; at most 128 hunks and 8 MiB of UTF-8 bytes.') }),
  glob: ToolObject({
    pattern: identifier('Wildcard pattern selecting files under the search directory.'),
    path: searchPath, include_hidden: includeHidden, include_ignored: Type.Optional(Type.Boolean({ description: 'Include files excluded by Workspace .gitignore rules. Hidden files still require include_hidden. Omit for false.' })), max_results: maxResults
  }),
  grep: ToolObject({
    pattern: identifier('Search expression; interpreted as literal text only when literal is true.'),
    path: searchPath,
    glob: Type.Optional(identifier('Wildcard filter for searched files. Omit to search all eligible files.')),
    literal: Type.Optional(Type.Boolean({ description: 'Interpret pattern as literal text. Omit for false (regular expression).' })),
    case_sensitive: Type.Optional(Type.Boolean({ description: 'Match case exactly. Omit for true.' })),
    include_hidden: includeHidden, include_ignored: Type.Optional(Type.Boolean({ description: 'Include files excluded by Workspace .gitignore rules. Hidden files still require include_hidden. Omit for false.' })), max_results: maxResults,
    max_bytes_per_file: Type.Optional(Type.Integer({ minimum: 4, maximum: 10485760,
      description: 'Maximum bytes scanned per file. Omit for 1048576 bytes. Larger files make the result incomplete.' }))
  }),
  terminal_command_run: ToolObject({
    command: identifier('Executable name or path in direct mode. With shell_executable_path, this is the complete script passed as one Shell argument.'),
    shell_executable_path: Type.Optional(Type.String({ minLength: 1, maxLength: 4096, description: 'Absolute executable path from the Workspace Executor Shell list. Omit to run the command directly.' })),
    args: Type.Optional(Type.Array(Type.String({ description: 'One literal command-line argument; an empty argument is valid.' }),
      { description: 'Arguments passed to the executable in order. Omit for no arguments.' })),
    cwd: Type.Optional(Type.String({ minLength: 1, description: 'Working directory, absolute or relative to the first Workspace root. Omit for that root.' })),
    env: Type.Optional(Type.Unsafe<Record<string, string>>({ type: 'object', additionalProperties: Type.String(),
      description: 'Environment variable overrides. Values are strings, including empty strings. Omit for no overrides.' })),
    timeout_ms: Type.Optional(Type.Integer({ minimum: 1, maximum: 2147483647,
      description: 'Execution timeout in milliseconds. Omit to use worker.timeoutMs from the active configuration.' })),
    output_limit_bytes: Type.Optional(Type.Integer({ minimum: 1, maximum: 2147483647,
      description: 'Captured output limit in bytes. Omit to use worker.outputLimitBytes from the active configuration.' }))
  }, { allOf: [{ if: { required: ['shell_executable_path'] }, then: { properties: { args: { type: 'array', maxItems: 0 } } } }] }),
  git_worktree_create: ToolObject({
    target_workspace_id: identifier('Destination Workspace on the same Executor.'),
    source_root_index: Type.Integer({ minimum: 0, description: 'Zero-based source Workspace root index.' }),
    target_root_index: Type.Integer({ minimum: 0, description: 'Zero-based destination Workspace root index.' }),
    target_name: Type.String({ minLength: 1, maxLength: 255, description: 'Name of a new directory directly under the destination root.' }),
    branch: Type.String({ minLength: 1, maxLength: 255, description: 'Name of a new Git branch created at the source HEAD.' })
  })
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

export const lspMethods = ['textDocument/didOpen', 'textDocument/didChange', 'textDocument/didClose', 'textDocument/didSave',
  'textDocument/diagnostic', 'textDocument/hover', 'textDocument/definition', 'textDocument/references',
  'textDocument/rename', 'textDocument/codeAction', 'textDocument/completion', 'project/diagnostic', 'project/symbol', 'workspace/symbol'] as const

export const lspInput = ToolObject({
  server_id: identifier('Configured Language Server ID available in the current Project.'),
  session_id: Type.Optional(identifier('Language Server session identity. Omit for default.')),
  method: StringEnum(lspMethods, { description: 'Allowed Language Server request or notification method.' }),
  params: Type.Optional(Type.Unsafe<Record<string, Json>>({ ...JsonObject,
    description: 'Method-specific protocol parameters. Omit for an empty object. File URIs must obey Workspace access rules.' }))
})

export const revertInput = ToolObject({
  call_ids: Type.Array(identifier('ID of an edit_file or patch_file Call in the current Workspace.'), {
    minItems: 1, description: 'Calls whose file changes should be reverted. Duplicate IDs are handled once.' }),
  force: Type.Optional(Type.Boolean({ description: 'Allow reverting over content changed since those Calls. Omit for false.' }))
})

export const skillInput = ToolObject({})

export const workspaceInputs = { list_workspaces: ToolObject({}) } as const

function sourceWorkspaceInput<P extends TProperties>(schema: TObject<P>) {
  return ToolObject({ ...schema.properties,
    source_workspace_id: Type.Optional(identifier('Source Workspace ID returned by list_workspaces in the current Project. Omit for the active Workspace; the Workspace binding selects the execution endpoint.'))
  }, schema)
}

export const routedExecutorInputs = {
  read_pdf: sourceWorkspaceInput(executorInputs.read_pdf),
  read_file: sourceWorkspaceInput(executorInputs.read_file),
  view_image: sourceWorkspaceInput(executorInputs.view_image),
  glob: sourceWorkspaceInput(executorInputs.glob),
  grep: sourceWorkspaceInput(executorInputs.grep)
} as const
