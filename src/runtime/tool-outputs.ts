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

const capability = ToolObject({
  id, title: text, description: text, inputSchema: JsonObject, outputSchema: Type.Optional(JsonObject),
  effect: StringEnum(['read_only', 'workspace_write', 'external', 'full']), adapterId: id,
  loadMode: StringEnum(['eager', 'deferred']), outputLimitBytes: count,
  defaultAssignment: Type.Optional(StringEnum(['all_new_agents', 'configured', 'none'])),
  kind: Type.Optional(StringEnum(['tool', 'slash_command', 'skill']))
})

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
  capability_search: ToolObject({ matches: Type.Array(capability), loaded: Type.Array(id),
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
  programmatic_tool_run: ToolObject({ value: JsonValue, logs: Type.Array(text) }),
  system_echo: JsonObject,
  todo: ToolObject({ items: Type.Array(kernelInputs.todo.properties.items.items), revision: count,
    agent_id: Type.Optional(id), updated_at: Type.Optional(text) }),
  ask_user: ToolObject({ answer: JsonValue }),
  subagent_create: ToolObject({ agent: document, message: nullableDocument, pending: nullableDocument, run: document }),
  agents_send_messages: ToolObject({ deliveries: Type.Array(ToolObject({
    agent_id: id, session_id: id, project_id: id, message_id: id, run_id: id, wake_requested: Type.Boolean()
  })) }),
  list_agents: ToolObject({
    session_id: id, project_id: id, task_id: id, root_agent_ids: Type.Array(id),
    agents: Type.Array(ToolObject({ agent_id: id, name: text, parent_agent_id: nullableText,
      state: StringEnum(['IDLE', 'RUNNING', 'WAITING', 'STOPPED']), depth: count }))
  }),
  list_sessions: ToolObject({ sessions: Type.Array(ToolObject({
    session_id: id, title: text, project_id: id, project_name: text, task_id: id, task_title: text,
    root_agent_id: nullableText, last_activity_at: text, archived: Type.Boolean()
  })) }),
  subagent_wait: Type.Union([
    ToolObject({ status: Type.Literal('message'), target_agent_id: id, pending_message: nullableDocument,
      message: document, after_message_id: id }),
    ToolObject({ status: Type.String({ minLength: 1, not: { const: 'message' } }), target_agent_id: id,
      active_run_ids: Type.Array(id), run: nullableDocument, message: nullableDocument })
  ]),
  slash_command: Type.Union([
    ToolObject({ commands: Type.Array(ToolObject({ name: id, description: text })) }),
    ToolObject({ id, agent_id: id, kind: Type.Literal('compaction'), content: text }, { additionalProperties: JsonValue })
  ])
} as const satisfies Record<keyof typeof kernelInputs, TSchema>

const evidence = ToolObject({ evidence_id: text, content_sha256: text, returned_bytes: count, scope: text,
  offset: count, next_offset: count, source_size_bytes: count, complete: Type.Boolean() })
const fileChange = ToolObject({ path: id, changed: Type.Boolean(), units_applied: count, bytes_written: count })

export const executorOutputs = {
  read_pdf: ToolObject({ file_hash: text, page_count: count,
    pages: Type.Array(ToolObject({ page: Type.Integer({ minimum: 1 }), text, warnings: Type.Array(text),
      tables: Type.Array(ToolObject({ rows: Type.Array(ToolObject({ cells: Type.Array(text) })),
        x: Type.Number(), y: Type.Number(), width: Type.Number(), height: Type.Number(), warnings: Type.Array(text) })) })),
    truncated: Type.Boolean(), next_page: count, evidence: Type.Optional(Type.Union([evidence, Type.Null()])) }),
  read_file: ToolObject({ content: text, truncated: Type.Boolean(), offset: count, next_offset: count,
    eof: Type.Boolean(), size_bytes: count, kind: StringEnum(['file', 'directory']), total_entries: count,
    evidence: Type.Optional(Type.Union([evidence, Type.Null()])), directory_digest: Type.Optional(text) }),
  view_image: ToolObject({ path: id, media_type: id, size_bytes: count, evidence: Type.Optional(evidence) }),
  edit_file: fileChange,
  patch_file: fileChange,
  glob: ToolObject({ matches: Type.Array(text), count, truncated: Type.Boolean(),
    gitignore_status: StringEnum(['applied', 'not_applicable', 'explicit_file', 'disabled', 'mixed', 'not_checked']), gitignore_path_ignored: Type.Boolean() }),
  grep: ToolObject({ matches: Type.Array(ToolObject({ path: text, line: Type.Integer({ minimum: 1 }), text })),
    count, truncated: Type.Boolean(), gitignore_status: StringEnum(['applied', 'not_applicable', 'explicit_file', 'disabled', 'mixed', 'not_checked']), gitignore_path_ignored: Type.Boolean() }),
  terminal_command_run: ToolObject({ exit_code: Type.Integer(), signal: text, stdout: text, stderr: text,
    duration_ms: count, stdout_truncated: Type.Boolean(), stderr_truncated: Type.Boolean() }),
  git_worktree_create: ToolObject({ path: id, branch: id, commit: Type.String({ pattern: '^(?:[0-9a-f]{40}|[0-9a-f]{64})$' }),
    source_root: id, target_root: id, executor_id: id })
} as const satisfies Record<keyof typeof executorInputs, TSchema>

export const webOutputs = {
  web_search: ToolObject({ query: text, mode: Type.Literal('standalone'), content_kind: Type.Literal('search_summary'),
    source_format: Type.Literal('embedded_text'), retrieved_at: text, content: text }),
  web_fetch: ToolObject({ url: id, format: StringEnum(['text', 'markdown', 'html']), media_type: text, content: text,
    status: StringEnum(['ok', 'requires_auth', 'blocked', 'requires_render', 'empty', 'unsupported_content']),
    retrieved_at: text, content_complete: Type.Boolean(), continuation: Type.Optional(text) })
} as const satisfies Record<keyof typeof webInputs, TSchema>

export const lspOutput = ToolObject({ method: id, response: JsonValue, notifications: Type.Array(JsonValue), restarted: Type.Boolean() })
export const revertOutput = ToolObject({ reverted_calls: Type.Array(ToolObject({ call_id: id,
  files: Type.Array(ToolObject({ path: id, action: StringEnum(['restored', 'deleted']) })) })) })

export const workspaceOutputs = {
  list_workspaces: ToolObject({ workspaces: Type.Array(ToolObject({ id, project_id: id, name: text,
    paths: Type.Array(text), executor_id: id, is_default: Type.Boolean(), revision: count
  }, { additionalProperties: JsonValue })) })
} as const satisfies Record<keyof typeof workspaceInputs, TSchema>
