import type { Json } from '../core/domain.js'
import { executorShellKinds } from '../adapters/executor.js'
import { jsonObject } from './helpers.js'
import type { RouteSpec } from './types.js'

const stringSchema = { type: 'string', minLength: 1 } as const
const revisionSchema = { type: 'integer', minimum: 0 } as const
const stringArraySchema = { type: 'array', minItems: 1, items: stringSchema } as const
const booleanSchema = { type: 'boolean' } as const

function batchIdField(path: string): string {
  if (path === '/api/v1/context-items/batch') return 'context_item_ids'
  if (path === '/api/v1/messages/batch') return 'message_ids'
  if (path === '/api/v1/results/batch') return 'result_ids'
  return 'call_ids'
}

export function requestBody(method: string, path: string): Json | null {
  if (method === 'post' && path === '/api/v1/pair/confirm') return objectSchema({ request_id: stringSchema }, ['request_id'])
  if (method === 'get' || method === 'delete') return null
  if (path === '/health/shutdown') return null
  if (path === '/api/v1/config/validate') return objectSchema({ content: { type: 'string', minLength: 1 } }, ['content'])
  if (path === '/api/v1/config/model-catalogs/:provider_id/community/refresh') return objectSchema({ source_provider_id: stringSchema }, ['source_provider_id'])
  if (path === '/api/v1/config' || path === '/api/v1/config/files/:file_id') return objectSchema({ content: { type: 'string', minLength: 1 }, expected_file_digest: stringSchema }, ['content', 'expected_file_digest'])
  if (path === '/api/v1/projects') return objectSchema({
    name: stringSchema, workspace_paths: stringArraySchema, executor_id: stringSchema, create_if_missing: booleanSchema
  }, ['name', 'workspace_paths'])
  if (path === '/api/v1/projects/:project_id') return objectSchema({ name: stringSchema, expected_revision: revisionSchema, max_subagent_depth: revisionSchema }, ['name', 'expected_revision'])
  if (path === '/api/v1/projects/:project_id/skills') return objectSchema({
    disabled_skill_ids: { type: 'array', uniqueItems: true, items: stringSchema }, expected_project_revision: revisionSchema
  }, ['disabled_skill_ids', 'expected_project_revision'])
  if (path === '/api/v1/projects/browse/open') return objectSchema({ workspace_paths: stringArraySchema, path: stringSchema, executor_id: stringSchema }, ['workspace_paths', 'path'])
  if (path === '/api/v1/projects/choose-folder') return objectSchema({ initial_path: stringSchema, executor_id: stringSchema })
  if (path === '/api/v1/calls/file-history') return objectSchema({ call_ids: stringArraySchema, preview_path: { type: 'string', minLength: 1, maxLength: 4096 } }, ['call_ids'])
  if (/\/projects\/:project_id\/workspaces(?:\/:workspace_id)?$/.test(path)) return objectSchema({
    name: stringSchema, paths: stringArraySchema, executor_id: stringSchema, is_default: booleanSchema, create_if_missing: booleanSchema, expected_revision: revisionSchema
  }, method === 'patch' ? ['name', 'paths', 'expected_revision'] : ['name', 'paths'])
  if (path.endsWith('/archive') || path.endsWith('/restore')) return objectSchema({ expected_revision: revisionSchema }, ['expected_revision'])
  if (path === '/api/v1/tasks' || path === '/api/v1/projects/:project_id/tasks') return objectSchema({ title: stringSchema }, ['title'])
  if (path === '/api/v1/tasks/:task_id') return objectSchema({ title: stringSchema, expected_revision: revisionSchema }, ['title', 'expected_revision'])
  if (path === '/api/v1/tasks/:task_id/sessions') return objectSchema({
    title: stringSchema, agent_name: stringSchema, model_reference: stringSchema, model_reasoning_effort: stringSchema,
    policy_preset: stringSchema, initial_prompt: { type: 'string' }, initial_message: { type: 'string' }
  }, ['title'])
  if (path === '/api/v1/sessions/:session_id') return objectSchema({ title: stringSchema, expected_revision: revisionSchema }, ['title', 'expected_revision'])
  if (path === '/api/v1/tasks/:task_id/agents' || path === '/api/v1/sessions/:session_id/agents') return agentBody()
  if (path === '/api/v1/agents/:agent_id') return objectSchema({ name: stringSchema, model_reference: stringSchema, model_reasoning_effort: stringSchema, policy_preset: stringSchema, expected_revision: revisionSchema }, ['expected_revision'])
  if (path === '/api/v1/agents/:agent_id/messages') return objectSchema({ text: stringSchema }, ['text'])
  if (path === '/api/v1/agents/:agent_id/side-questions') return objectSchema({ text: stringSchema }, ['text'])
  if (path === '/api/v1/agents/:agent_id/cancel' || path.endsWith('/retry') || path.endsWith('/capabilities/refresh')) return null
  if (path === '/api/v1/pending-messages/:pending_message_id') return objectSchema({ text: stringSchema, expected_revision: revisionSchema }, ['text', 'expected_revision'])
  if (path.endsWith('/pending-messages/reorder')) return objectSchema({ ids: stringArraySchema }, ['ids'])
  if (path.endsWith('/capabilities/load') || path.endsWith('/capabilities/unload')) return objectSchema({ capability_id: stringSchema }, ['capability_id'])
  if (path === '/api/v1/context/:context_item_id') return objectSchema({ body_text: stringSchema, expected_revision: revisionSchema }, ['body_text', 'expected_revision'])
  if (path === '/api/v1/context-overrides') return objectSchema({
    agent_id: stringSchema, target_kind: { enum: ['agent', 'message', 'result', 'artifact'] }, target_id: stringSchema, instructions: stringSchema, expected_context_revision: revisionSchema
  }, ['agent_id', 'target_kind', 'target_id', 'instructions'])
  if (path === '/api/v1/context-overrides/:context_override_id') return objectSchema({ instructions: stringSchema, expected_revision: revisionSchema }, ['instructions', 'expected_revision'])
  if (path.endsWith('/context/visibility')) return objectSchema({ turn_group_ids: stringArraySchema, visible: { type: 'boolean' }, expected_context_revision: revisionSchema }, ['turn_group_ids', 'visible', 'expected_context_revision'])
  if (path.endsWith('/context/reorder')) return objectSchema({ ordered_turn_group_ids: stringArraySchema, expected_context_revision: revisionSchema }, ['ordered_turn_group_ids', 'expected_context_revision'])
  if (path.endsWith('/context/projection/reset')) return objectSchema({
    expected_context_revision: revisionSchema,
    stages: { type: 'array', minItems: 1, uniqueItems: true, items: { type: 'string', enum: ['snip'] } }
  }, ['expected_context_revision'])
  if (path.endsWith('/context/preview')) return objectSchema({ expected_context_revision: revisionSchema }, ['expected_context_revision'])
  if (path.endsWith('/context/idle-compaction')) return objectSchema({ enabled: booleanSchema, expected_revision: revisionSchema }, ['enabled', 'expected_revision'])
  if (path.endsWith('/context/compact')) return objectSchema({ expected_context_revision: revisionSchema, focus: stringSchema }, ['expected_context_revision'])
  if (path.endsWith('/context/fork')) return objectSchema({
    through_turn_group_id: stringSchema, expected_context_revision: revisionSchema, name: stringSchema, model_reference: stringSchema, model_reasoning_effort: stringSchema
  }, ['through_turn_group_id', 'expected_context_revision', 'name'])
  if (path === '/api/v1/calls') return objectSchema({ workspace_id: stringSchema, agent_id: stringSchema, capability_id: stringSchema, arguments: {} }, ['workspace_id', 'agent_id', 'capability_id'])
  if (/\/calls\/:call_id\/(?:approve|reject|cancel)$/.test(path)) return objectSchema({ expected_revision: revisionSchema }, ['expected_revision'])
  if (path.endsWith('/calls/:call_id/answer')) return objectSchema({ expected_revision: revisionSchema, answer: {} }, ['expected_revision', 'answer'])
  if (path.endsWith('/results/:result_id/include')) return objectSchema({ agent_id: stringSchema, expected_context_revision: revisionSchema }, ['agent_id', 'expected_context_revision'])
  if (path.endsWith('/batch')) {
    const field = batchIdField(path)
    return objectSchema({ [field]: { ...stringArraySchema, maxItems: 128, items: { ...stringSchema, maxLength: 256 } } }, [field])
  }
  if (path.endsWith('/subagents')) return objectSchema({
    name: stringSchema, fork_context: { type: 'string', enum: ['full', 'compact', 'none'] }, focus: stringSchema,
    model_reference: stringSchema, model_reasoning_effort: stringSchema, initial_prompt: { type: 'string' }, initial_message: { type: 'string' }, message: { type: 'string' }
  }, ['name', 'fork_context'])
  if (path.endsWith('/subagent-messages')) return objectSchema({ target_agent_id: stringSchema, message: stringSchema }, ['target_agent_id', 'message'])
  if (path.endsWith('/runtime/maintenance/run')) return objectSchema({ before: stringSchema })
  return objectSchema({})
}

export function openapi(specs: readonly RouteSpec[], cookieName: string): Json {
  const paths: Record<string, Json> = {}
  for (const spec of specs) {
    const path = spec.path.replace(/:([a-zA-Z0-9_]+)/g, '{$1}')
    const current = paths[path]
    const operations: Record<string, Json> = {}
    if (current !== undefined && jsonObject(current)) Object.assign(operations, current)
    const body = requestBody(spec.method, spec.path)
    paths[path] = {
      ...operations,
      [spec.method]: {
        operationId: operationId(spec.method, spec.path),
        parameters: parameters(spec.method, spec.path),
        ...(spec.path.startsWith('/api/v1/') && !spec.path.startsWith('/api/v1/pair/') ? { security: [{ PairCookie: [] }, { PairBearer: [] }] } : {}),
        ...(body === null ? {} : { requestBody: { required: true, content: { 'application/json': { schema: body } } } }),
        responses: responses(spec.method, spec.path)
      }
    }
  }
  return {
    openapi: '3.1.0',
    info: { title: 'Lens Core API', version: '1.0.0' },
    paths,
    components: {
      securitySchemes: {
        PairCookie: { type: 'apiKey', in: 'cookie', name: cookieName, description: 'HttpOnly paired browser credential. Identity headers remain required.' },
        PairBearer: {
          type: 'http',
          scheme: 'bearer',
          description: 'Pair credential issued by the local administrator. Send the client identity headers alongside Authorization: Bearer <credential>.'
        }
      },
      schemas: {
        Success: {
          type: 'object',
          required: ['data', 'correlation_id'],
          properties: { data: {}, correlation_id: { type: 'string' }, meta: { type: 'object', additionalProperties: true } },
          additionalProperties: false
        },
        Error: {
          type: 'object',
          required: ['error', 'correlation_id'],
          properties: {
            error: {
              type: 'object',
              required: ['code', 'message', 'details', 'retryable'],
              properties: { code: { type: 'string' }, message: { type: 'string' }, retryable: { type: 'boolean' }, details: {} },
              additionalProperties: false
            },
            correlation_id: { type: 'string' }
          },
          additionalProperties: false
        }
      }
    }
  }
}

function agentBody(): Json {
  return objectSchema({
    name: stringSchema, model_reference: stringSchema, model_reasoning_effort: stringSchema, policy_preset: stringSchema, message: { type: 'string' }
  }, ['name'])
}

function objectSchema(properties: Readonly<Record<string, Json>>, required: readonly string[] = []): Json {
  return { type: 'object', properties, required, additionalProperties: false }
}

function parameters(method: string, path: string): Json {
  const result: Json[] = []
  if (method === 'get' && path === '/api/v1/calls/:call_id/terminal') result.push({ name: 'cursor', in: 'query', required: false, schema: stringSchema })
  if (method === 'get' && path === '/api/v1/projects/browse') {
    result.push({ name: 'executor_id', in: 'query', required: false, schema: stringSchema })
  }
  for (const match of path.matchAll(/:([a-zA-Z0-9_]+)/g)) {
    result.push({ name: match[1] ?? '', in: 'path', required: true, schema: stringSchema })
  }
  if (path.startsWith('/api/v1/')) {
    result.push(
      { name: 'X-Lens-Client-Kind', in: 'header', required: true, schema: { type: 'string', enum: ['native', 'browser'] } },
      { name: 'X-Lens-Client-Mac', in: 'header', required: false, schema: stringSchema },
      { name: 'X-Lens-Hardware-Id', in: 'header', required: false, schema: stringSchema },
      { name: 'X-Lens-Browser-Fingerprint', in: 'header', required: false, schema: stringSchema },
      { name: 'X-Lens-Project-Id', in: 'header', required: false, schema: stringSchema }
    )
  }
  if (method === 'get' && (/\/tasks$|\/sessions$|\/runs$|\/steps$|\/calls$|\/artifacts$|\/context$|\/timeline$|\/model-attempts$|\/partitions$|\/turn-groups$|\/effects$|\/decisions$|\/logs$|\/traces$|\/agent-ops$/.test(path))) {
    result.push(
      { name: 'cursor', in: 'query', required: false, schema: stringSchema },
      { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 500 } }
    )
  }
  if (method === 'delete') result.push({ name: 'expected_revision', in: 'query', required: true, schema: revisionSchema })
  if (idempotentRoute(method, path)) result.push({ name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string', pattern: '^[A-Za-z0-9._:-]{1,128}$' } })
  return result
}

function idempotentRoute(method: string, path: string): boolean {
  return method === 'post' && (path === '/api/v1/tasks/:task_id/sessions'
    || path === '/api/v1/agents/:agent_id/messages'
    || path === '/api/v1/agents/:agent_id/side-questions'
    || path === '/api/v1/agents/:agent_id/side-questions/:side_agent_id/include'
    || path === '/api/v1/calls'
    || path.endsWith('/subagents')
    || path.endsWith('/subagent-messages'))
}

function responses(method: string, path: string): Json {
  const errors = errorResponses(path.startsWith('/api/v1/'))
  if (path === '/api/v1/agents/:agent_id/context/turn-groups/:turn_group_id/effects') {
    const nullableText = { anyOf: [stringSchema, { type: 'null' }] }
    const item = objectSchema({
      call_id: stringSchema, workspace_id: stringSchema, capability_id: stringSchema,
      effect: stringSchema, state: stringSchema, outcome: nullableText, outcome_unknown: booleanSchema,
      parent_call_id: nullableText, revision: revisionSchema, step_ordinal: revisionSchema,
      classification: { type: 'string', enum: ['pending', 'unknown', 'coordinator', 'file_candidate', 'other_effect'] }
    }, ['call_id', 'workspace_id', 'capability_id', 'effect', 'state', 'outcome', 'outcome_unknown', 'parent_call_id', 'revision', 'step_ordinal', 'classification'])
    const data = objectSchema({
      turn_group_id: stringSchema, group_state: stringSchema, group_kind: stringSchema,
      context_revision: revisionSchema, active_run: booleanSchema, inventory: { type: 'string', enum: ['recorded_calls', 'unlinked_context'] },
      items: { type: 'array', items: item }, next_cursor: nullableText, collection_revision: revisionSchema
    }, ['turn_group_id', 'group_state', 'group_kind', 'context_revision', 'active_run', 'inventory', 'items', 'next_cursor', 'collection_revision'])
    const schema = objectSchema({ data, correlation_id: stringSchema }, ['data', 'correlation_id'])
    return { '200': { description: 'Recorded turn effects; file candidates require a separate history preview', content: { 'application/json': { schema } } }, ...errors }
  }
  if (path === '/api/v1/agents/:agent_id/side-questions') {
    const nullableText = { anyOf: [{ type: 'string' }, { type: 'null' }] }
    const sideQuestion = objectSchema({
      agent_id: stringSchema, session_id: stringSchema, run_id: stringSchema,
      source_context_revision: revisionSchema, source_turn_group_id: nullableText, question: stringSchema,
      answer: nullableText, state: stringSchema, outcome: nullableText, error_code: nullableText, created_at: stringSchema
    }, ['agent_id', 'session_id', 'run_id', 'source_context_revision', 'source_turn_group_id', 'question', 'answer', 'state', 'outcome', 'error_code', 'created_at'])
    const data = method === 'get' ? objectSchema({ items: { type: 'array', items: sideQuestion, maxItems: 50 }, truncated: booleanSchema }, ['items', 'truncated']) : sideQuestion
    const schema = objectSchema({ data, correlation_id: stringSchema }, ['data', 'correlation_id'])
    return { [method === 'get' ? '200' : '201']: { description: 'Isolated side questions', content: { 'application/json': { schema } } }, ...errors }
  }
  if (path === '/api/v1/events') return { '200': { description: 'Server-sent RuntimeEvent stream', content: { 'text/event-stream': { schema: { type: 'string' } } } }, ...errors }
  if (path.endsWith('/runtime/metrics')) return { '200': { description: 'Prometheus metrics', content: { 'text/plain': { schema: { type: 'string' } } } }, ...errors }
  if (path === '/api/v1/projects/:project_id/workspaces/:workspace_id/shells') {
    const shell = objectSchema({ kind: { type: 'string', enum: executorShellKinds }, executable: stringSchema }, ['kind', 'executable'])
    const data = objectSchema({ shells: { type: 'array', items: shell, maxItems: 32 }, truncated: booleanSchema }, ['shells', 'truncated'])
    const schema = objectSchema({ data, correlation_id: stringSchema }, ['data', 'correlation_id'])
    return { '200': { description: 'Shell presets available on the selected Workspace Executor', content: { 'application/json': { schema } } }, ...errors }
  }
  if (path === '/api/v1/agents/:agent_id/context/idle-compaction') {
    const nullableString = { anyOf: [stringSchema, { type: 'null' }] }
    const data = objectSchema({
      agent_id: stringSchema, enabled: booleanSchema, global_enabled: booleanSchema,
      state: { type: 'string', enum: ['disabled', 'waiting', 'running', 'succeeded', 'failed', 'superseded', 'interrupted'] },
      revision: revisionSchema, last_context_revision: { anyOf: [revisionSchema, { type: 'null' }] },
      last_started_at: nullableString, last_finished_at: nullableString, last_error_code: nullableString,
      last_attempt_id: nullableString, last_attempt_usage: { anyOf: [{ type: 'object', additionalProperties: true }, { type: 'null' }] },
      idle_ms: { type: 'integer', minimum: 60000 }, threshold_percent: { type: 'integer', minimum: 1, maximum: 100 }
    }, ['agent_id', 'enabled', 'global_enabled', 'state', 'revision', 'last_context_revision', 'last_started_at', 'last_finished_at', 'last_error_code', 'last_attempt_id', 'last_attempt_usage', 'idle_ms', 'threshold_percent'])
    const schema = objectSchema({ data, correlation_id: stringSchema }, ['data', 'correlation_id'])
    return { '200': { description: 'Idle Compaction settings and latest status', content: { 'application/json': { schema } } }, ...errors }
  }
  if (path === '/api/v1/projects/:project_id/skills') {
    const source = objectSchema({ workspace_index: { type: 'integer', minimum: 1 }, path: stringSchema }, ['workspace_index', 'path'])
    const item = objectSchema({ capability_id: stringSchema, name: stringSchema, description: { type: 'string' }, source, outdated_agents: revisionSchema }, ['capability_id', 'name', 'description'])
    const issue = objectSchema({ code: stringSchema, source, retained: booleanSchema, reason: stringSchema, capability_id: stringSchema, selected_source: source }, ['code', 'source'])
    const data = objectSchema({
      project_revision: revisionSchema, disabled_skill_ids: { type: 'array', items: stringSchema },
      skills: { type: 'array', items: item }, discovery_available: booleanSchema,
      unshared_executors: { type: 'array', items: stringSchema },
      issues: { type: 'array', items: issue }
    }, ['project_revision', 'disabled_skill_ids', 'skills'])
    const schema = objectSchema({ data, correlation_id: stringSchema, meta: { type: 'object', additionalProperties: true } }, ['data', 'correlation_id'])
    return { '200': { description: 'Project Skill availability and disabled identifiers', content: { 'application/json': { schema } } }, ...errors }
  }
  if (path === '/api/v1/calls/file-history') {
    const text = { type: 'string' } as const
    const preview = objectSchema({
      path: stringSchema, before_hash: text, after_hash: text, before_text: text, after_text: text,
      before_exists: booleanSchema, after_exists: booleanSchema, binary: booleanSchema, truncated: booleanSchema
    }, ['path', 'before_hash', 'after_hash', 'before_text', 'after_text', 'before_exists', 'after_exists', 'binary', 'truncated'])
    const data = objectSchema({
      calls: { type: 'array', items: objectSchema({ call_id: stringSchema, found: booleanSchema, status: text,
        sequence: { type: 'integer', minimum: 0 }, paths: { type: 'array', items: text } }, ['call_id', 'found', 'status', 'sequence', 'paths']) },
      preview: { anyOf: [preview, { type: 'null' }] }
    }, ['calls'])
    const schema = objectSchema({ data, correlation_id: stringSchema, meta: { type: 'object', additionalProperties: true } }, ['data', 'correlation_id'])
    return { '200': { description: 'File history and optional bounded before/after content', content: { 'application/json': { schema } } }, ...errors }
  }
  if (path === '/api/v1/artifacts/:artifact_id') {
    const content = { 'application/octet-stream': { schema: { type: 'string', contentEncoding: 'binary' } } }
    return { '200': { description: 'Artifact bytes', content }, '206': { description: 'Artifact byte range', content }, ...errors }
  }
  const status = method === 'post' && (/\/projects$|\/workspaces$|\/tasks$|\/sessions$|\/agents$|\/subagents$|\/context-overrides$|\/context\/fork$|\/results\/:result_id\/include$/.test(path)) ? '201'
    : method === 'post' && (path === '/health/shutdown' || path.endsWith('/messages') || path === '/api/v1/calls' || path.endsWith('/subagent-messages') || path.endsWith('/side-questions/:side_agent_id/include') || path.endsWith('/retry')) ? '202'
      : '200'
  return { [status]: { description: 'Success', content: { 'application/json': { schema: { '$ref': '#/components/schemas/Success' } } } }, ...errors }
}

function errorResponses(protectedRoute: boolean): Readonly<Record<string, Json>> {
  const response = { description: 'Error', content: { 'application/json': { schema: { '$ref': '#/components/schemas/Error' } } } }
  return Object.fromEntries(['400', ...(protectedRoute ? ['401'] : []), '403', '404', '409', '413', '416', '422', '428', '500', '502', '503'].map((status) => [status, response]))
}

function operationId(method: string, path: string): string {
  return `${method}_${path.replace(/^\/api\/v1\//, '').replace(/^\//, '').replace(/[:/.-]+/g, '_') || 'root'}`
}
