import { JsonObject, JsonValue, StringEnum, ToolObject, Type } from './tool-schema.js'
import { kernelInputs } from './tool-inputs.js'
import type { executorInputs, webInputs, workspaceInputs } from './tool-inputs.js'
import type { TSchema } from '@sinclair/typebox'

const text = Type.String()
const id = Type.String({ minLength: 1 })
const count = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })
const nullableText = Type.Union([text, Type.Null()])
const nullableCount = Type.Union([count, Type.Null()])
const document = ToolObject({ id }, { additionalProperties: JsonValue,
  description: 'Stored entity with its identity and current JSON metadata.' })
const nullableDocument = Type.Union([document, Type.Null()])
const range = {
  content: text, offset: count, end_offset: count, total_bytes: count,
  has_more: Type.Boolean(), next_offset: nullableCount
}
const artifactIdentity = {
  artifact_id: id, sha256: id, integrity: Type.Literal('verified'),
  capture: StringEnum(['complete', 'partial', 'unknown']), stored: Type.Literal('full')
}
const skillProperties = { instructions: text, base_directory: id, files: Type.Array(text), file_list_truncated: Type.Boolean() }
export const skillOutput = ToolObject(skillProperties)

const todoOutput = ToolObject({ items: kernelInputs.todo_update.properties.items, revision: count,
  agent_id: Type.Optional(id), updated_at: Type.Optional(text) })

export const kernelOutputs = {
  history_search: ToolObject({
    matches: Type.Array(ToolObject({ context_item_id: id, source_id: nullableText, agent_id: id,
      session_id: id, task_id: id, agent_name: text, parent_agent_id: nullableText,
      ordinal: count, role: nullableText, kind: text, locked: Type.Boolean(), revision: count, snippet: text })),
    has_more: Type.Boolean(), next_after_context_item_id: nullableText, next_after_ordinal: nullableCount
  }),
  history_read: ToolObject({
    context_item_id: nullableText, source_id: nullableText, role: nullableText,
    agent_id: nullableText, session_id: nullableText, task_id: nullableText,
    agent_name: nullableText, parent_agent_id: nullableText, kind: nullableText,
    locked: Type.Boolean(), digest: id, view: Type.Literal('full_context_range'), ...range
  }),
  artifact_read: ToolObject({ ...artifactIdentity, view: Type.Literal('range'), ...range }),
  artifact_search: ToolObject({ ...artifactIdentity, view: Type.Literal('search'), query: text,
    matches: Type.Array(ToolObject({ offset: count, text })), next_offset: nullableCount, has_more: Type.Boolean() }),
  wait_tools: ToolObject({ timed_out: Type.Boolean(), calls: Type.Array(JsonObject) }),
  cancel_tool: ToolObject({ calls: Type.Array(JsonObject) }),
  get_tool_result: JsonObject,
  capability_search: Type.Array(ToolObject({ id, title: text, description: text })),
  capability_load: ToolObject({ loaded: Type.Array(id),
    effective_from: Type.Literal('next_eligible_model_attempt') }),
  skill: Type.Union([
    ToolObject({ skills: Type.Array(ToolObject({ name: id, title: text, description: text, loaded: Type.Boolean() })) }),
    ToolObject({ base_directory: id, files: Type.Array(text, { description: 'Sample of relative resource paths, not a complete recursive listing.' }),
      file_list_truncated: Type.Boolean({ description: 'Whether the sample omits resources. Use authorized read_file directory pages to browse further.' }),
      name: id, loaded: Type.Literal(true), file_list_sampled: Type.Literal(true),
      effective_from: Type.Literal('next_eligible_model_attempt') })
  ]),
  get_system_time: ToolObject({ unix_ms: count,
    utc: Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}Z$' }),
    local: Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}[+-]\\d{2}:\\d{2}$' }) }),
  sleep_milliseconds: ToolObject({ started_at_unix_ms: count, ended_at_unix_ms: count }),
  programmatic_tool_run: ToolObject({ value: JsonValue, logs: Type.Array(text), images: Type.Optional(Type.Array(id)) }),
  system_echo: JsonObject,
  todo_read: todoOutput,
  todo_update: todoOutput,
  ask_user: ToolObject({ answer: JsonValue }),
  subagent_interrupt: ToolObject({ agent_id: id, cancel_background: Type.Boolean() }),
  subagent_create: ToolObject({ agent: document, message: nullableDocument, pending: nullableDocument, run: document }),
  agents_send_messages: ToolObject({ deliveries: Type.Array(ToolObject({
    agent_id: id, session_id: id, project_id: id, message_id: id, run_id: id, wake_requested: Type.Boolean()
  })) }),
  list_agents: ToolObject({
    session_id: id, project_id: id, task_id: id, root_agent_ids: Type.Array(id),
    agents: Type.Array(ToolObject({ agent_id: id, name: text, parent_agent_id: nullableText,
      state: StringEnum(['IDLE', 'RUNNING', 'WAITING', 'STOPPED']), depth: count,
      role: text, model: text, model_reasoning_effort: text, task: text, run_id: nullableText, phase: text, wait_reason: nullableText,
      current_tools: Type.Array(ToolObject({ call_id: id, capability_id: id, state: text })), last_activity_at: text,
      last_result: Type.Union([Type.Null(), ToolObject({ run_id: id, outcome: text, text })]) }))
  }),
  list_sessions: ToolObject({ sessions: Type.Array(ToolObject({
    session_id: id, title: text, project_id: id, project_name: text, task_id: id, task_title: text,
    root_agent_id: nullableText, last_activity_at: text, archived: Type.Boolean()
  })) }),
  wait_agents: ToolObject({
    status: StringEnum(['ready', 'timeout']), cursor: id,
    events: Type.Array(ToolObject({ agent_id: id, type: StringEnum(['message', 'result']),
      run: Type.Optional(document), message: nullableDocument }))
  }),
  slash_command: Type.Union([
    ToolObject({ commands: Type.Array(ToolObject({ name: id, description: text })) }),
    ToolObject({ id, agent_id: id, kind: Type.Literal('compaction'), content: text }, { additionalProperties: JsonValue })
  ])
} as const satisfies Record<keyof typeof kernelInputs, TSchema>

const evidence = ToolObject({ evidence_id: text, content_sha256: text, returned_bytes: count, scope: text,
  offset: count, next_offset: count, source_size_bytes: count, complete: Type.Boolean() })
const fileChange = ToolObject({ path: id, changed: Type.Boolean(), units_applied: count, bytes_written: count })

const truncationReasons = Type.Array(StringEnum(['max_results', 'output_bytes', 'max_bytes_per_file']))
const readPage = {
  content: text, truncated: Type.Boolean(), offset: count, cursor: Type.Optional(id),
  eof: Type.Boolean(), size_bytes: count, kind: StringEnum(['file', 'directory']), total_entries: count
}
const readEvidence = Type.Optional(Type.Union([evidence, Type.Null()]))

const terminalOutput = ToolObject({
  terminal_id: id, view: StringEnum(['raw', 'stream', 'screen', 'screenshot']), output: text,
  state: text, running: Type.Boolean(), stdin_open: Type.Boolean(), tty: Type.Boolean(),
  columns: count, rows: count, exit_code: Type.Integer(), signal: text, duration_ms: count,
  offset: count, next_offset: count, total_bytes: count, has_more: Type.Boolean(),
  over_limit: Type.Boolean(), raw_base64: Type.Optional(text)
})

export const executorOutputs = {
  read_file: Type.Union([
    ToolObject({ ...readPage, evidence: readEvidence }),
    ToolObject({ files: Type.Array(ToolObject({ ...readPage, path: id })), truncated: Type.Boolean(), evidence: readEvidence })
  ]),
  view_image: ToolObject({ path: id, media_type: id, size_bytes: count, evidence: Type.Optional(evidence) }),
  edit_file: fileChange,
  patch_file: ToolObject({ changed: Type.Boolean(), files: Type.Array(ToolObject({
    path: id, operation: StringEnum(['add', 'update', 'delete', 'move']), move_to: text,
    changed: Type.Boolean(), units_applied: count, bytes_written: count
  })) }),
  glob: ToolObject({ matches: Type.Array(text), count, truncated: Type.Boolean(), truncation_reasons: truncationReasons,
    gitignore_status: StringEnum(['applied', 'not_applicable', 'explicit_file', 'disabled', 'mixed', 'not_checked']), gitignore_path_ignored: Type.Boolean() }),
  grep: ToolObject({ matches: Type.Array(Type.Union([
    ToolObject({ path: id, line: Type.Integer({ minimum: 1 }), text, column: Type.Optional(count), context: Type.Optional(Type.Boolean()) }),
    ToolObject({ path: id, count: Type.Optional(count) })
  ])), output_mode: StringEnum(['content', 'files', 'count']), truncation_reasons: truncationReasons,
    count, truncated: Type.Boolean(), gitignore_status: StringEnum(['applied', 'not_applicable', 'explicit_file', 'disabled', 'mixed', 'not_checked']), gitignore_path_ignored: Type.Boolean() }),
  list_terminals: ToolObject({ terminals: Type.Array(ToolObject({
    terminal_id: id, launch_call_id: text, command: text, command_truncated: Type.Boolean(), shell_executable_path: text,
    cwd: text, started_at: text, duration_ms: count, execution_limit_ms: count, output_limit_bytes: count,
    unread_bytes: count, unread_offset: count, running: Type.Boolean(), tty: Type.Boolean(), stdin_open: Type.Boolean(),
    exit_code: Type.Integer(), signal: text, total_bytes: count, over_limit: Type.Boolean(), columns: count, rows: count, state: text, revision: count
  })) }),
  terminal_command_run: terminalOutput,
  terminal_interact: terminalOutput,
  terminal_read: terminalOutput
} as const satisfies Record<keyof typeof executorInputs, TSchema>

export const webOutputs = {
  web_search: ToolObject({ query: text, mode: Type.Literal('standalone'), content_kind: Type.Literal('search_summary'),
    source_format: Type.Literal('embedded_text'), retrieved_at: text, content: text }),
  web_fetch: ToolObject({ url: id, format: StringEnum(['text', 'markdown', 'html']), media_type: text, content: text,
    status: StringEnum(['ok', 'requires_auth', 'blocked', 'requires_render', 'empty', 'unsupported_content']),
    retrieved_at: text, content_complete: Type.Boolean(), continuation: Type.Optional(text) })
} as const satisfies Record<keyof typeof webInputs, TSchema>

export const workspaceOutputs = {
  list_workspaces: ToolObject({ workspaces: Type.Array(ToolObject({ id, project_id: id, name: text,
    paths: Type.Array(text), executor_id: id, is_default: Type.Boolean(), revision: count
  }, { additionalProperties: JsonValue })) })
} as const satisfies Record<keyof typeof workspaceInputs, TSchema>
