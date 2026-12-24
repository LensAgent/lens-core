import type { FastifyRequest } from 'fastify'
import { expectedRevision, jsonValue, optionalText, text } from '../../core/codec.js'
import { fail } from '../../core/domain.js'
import { applyPurge, commitPurge } from '../../runtime/cleanup.js'
import { archivedTerminal } from '../../runtime/terminal-history.js'
import type { Document } from '../../store/store.js'
import {
  body,
  configMeta,
  jsonObject,
  param,
  projectExecutorOperation,
  query,
  recordWindow,
  runtimeMeta,
  strings,
  stringValue
} from '../helpers.js'
import { streamEvents } from '../sse.js'
import type { RouteKit } from '../types.js'

export function registerExecutionRoutes(kit: RouteKit): void {
  const { dependencies, route, context, project, requestAuthority, page, storageStats, ingressCommand, replyClientSignal } = kit

  route('GET', '/api/v1/agents/:agent_id/runs', (request) => ({ data: dependencies.store.listRuns(project(request), param(request, 'agent_id'), page(request)) }))
  route('GET', '/api/v1/runs/:run_id', (request) => ({ data: dependencies.store.runDetail(project(request), param(request, 'run_id')) }))
  route('GET', '/api/v1/runs/:run_id/steps', (request) => ({ data: dependencies.store.listSteps(project(request), param(request, 'run_id'), page(request)) }))
  route('GET', '/api/v1/runs/:run_id/timeline', (request) => ({ data: dependencies.store.runTimeline(project(request), param(request, 'run_id'), page(request)) }))
  route('GET', '/api/v1/steps/:step_id', (request) => ({ data: dependencies.store.getStep(project(request), param(request, 'step_id')) }))
  route('GET', '/api/v1/steps/:step_id/output', (request) => ({ data: dependencies.store.stepOutput(project(request), param(request, 'step_id')) }))
  route('GET', '/api/v1/steps/:step_id/goal', (request) => {
    const projectId = project(request)
    const runId = stringValue(dependencies.store.getStep(projectId, param(request, 'step_id')).run_id)
    return { data: dependencies.store.getRunGoal(projectId, runId) }
  })
  route('GET', '/api/v1/agents/:agent_id/cache-usage', (request) => ({ data: dependencies.store.cacheUsage(project(request), param(request, 'agent_id')) }))
  route('GET', '/api/v1/agents/:agent_id/model-attempts', (request) => ({ data: dependencies.store.listAttempts(project(request), 'agent_id', param(request, 'agent_id'), page(request)) }))
  route('GET', '/api/v1/steps/:step_id/model-attempts', (request) => ({ data: dependencies.store.listAttempts(project(request), 'step_id', param(request, 'step_id'), page(request)) }))
  route('GET', '/api/v1/model-attempts/:attempt_id', (request) => ({ data: dependencies.store.getAttempt(project(request), param(request, 'attempt_id')) }))
  route('GET', '/api/v1/steps/:step_id/partitions', (request) => ({ data: dependencies.store.listPartitions(project(request), param(request, 'step_id'), page(request)) }))
  route('GET', '/api/v1/steps/:step_id/calls', (request) => ({ data: dependencies.store.listCalls(project(request), page(request), { stepId: param(request, 'step_id') }) }))

  route('GET', '/api/v1/calls', (request) => ({
    data: dependencies.store.listCalls(project(request), page(request), { ...(typeof query(request).state === 'string' ? { state: query(request).state as string } : {}) })
  }))
  route('POST', '/api/v1/calls', (request, reply) => {
    const projectId = project(request)
    const input = body(request)
    const capabilityId = text(input.capability_id, 'capability_id')
    const workspaceId = text(input.workspace_id, 'workspace_id')
    const agentId = text(input.agent_id, 'agent_id')
    const argumentsValue = jsonValue(input.arguments ?? {})
    const command = ingressCommand(request, 'call.create', {
      capability_id: capabilityId,
      workspace_id: workspaceId,
      agent_id: agentId,
      arguments: argumentsValue
    }, 'DIRECT_REQUEST_KEY_REQUIRED')
    const replay = dependencies.store.ingressReplay(command)
    if (replay !== null) return reply.status(202).send({ data: dependencies.store.callSummary(projectId, stringValue(replay.id)) })
    const runtime = dependencies.runtime(projectId)
    const effect = runtime.registry.effect(capabilityId, argumentsValue)
    const call = dependencies.store.createCall(projectId, {
      workspaceId,
      agentId,
      source: 'user',
      capabilityId,
      arguments: argumentsValue,
      effect,
      state: 'QUEUED',
      authorization: requestAuthority(request),
      ingress: command
    })
    const callId = stringValue(call.id)
    runtime.calls.dispatch(projectId, callId)
    return reply.status(202).send({ data: dependencies.store.callSummary(projectId, callId) })
  })
  route('GET', '/api/v1/calls/:call_id/terminal', async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    const projectId = project(request)
    const callId = param(request, 'call_id')
    const call = dependencies.store.getCall(projectId, callId)
    if (call.capability_id !== 'terminal_command_run' || !jsonObject(call.input) || typeof call.input.command !== 'string') {
      fail('TERMINAL_REQUIRED', 400, 'Select a command launch Call.')
    }
    const authority = requestAuthority(request)
    const workspaceId = stringValue(call.workspace_id)
    const agentId = typeof call.agent_id === 'string' ? call.agent_id : null
    const workspacePaths = dependencies.store.projectWorkspacePaths(projectId, workspaceId)
    const executor = dependencies.executorRouter?.workspace(projectId, workspaceId) ?? dependencies.executor
    const cursor = optionalText(query(request).cursor, 'cursor', 64) ?? '0'
    if (!/^\d+$/u.test(cursor) || !Number.isSafeInteger(Number(cursor))) fail('INVALID_INPUT', 400, 'Invalid terminal byte offset.')
    const terminalId = stringValue(call.terminal_id)
    const archive = agentId === null ? undefined : archivedTerminal(dependencies.artifacts, projectId, agentId, workspaceId, terminalId, authority)
    const signal = replyClientSignal(request, reply)
    const result = await projectExecutorOperation(() => executor.execute({
      terminalObserver: true, ...(archive ? { archivedTerminal: archive } : {}),
      projectId, agentId, callId, workspaceId, workspacePaths, signal, authorization: authority,
      ...(agentId === null ? {} : { taskId: stringValue(dependencies.store.getAgent(projectId, agentId).task_id) }),
      fullAccess: call.policy === 'full_access', capabilityId: 'terminal_read',
      arguments: { terminal_id: terminalId, offset: Number(cursor), view: 'raw' }
    }))
    if (!jsonObject(result.content)) fail('EXECUTOR_PROTOCOL_ERROR', 503, 'Invalid terminal output.')
    return { data: result.content.structured_content }
  })
  route('GET', '/api/v1/calls/:call_id', (request) => ({ data: dependencies.store.callDetail(project(request), param(request, 'call_id')) }))

  const decisionResponse = (request: FastifyRequest, decision: { readonly call: Document; readonly result: Document | null }) => ({
    call: dependencies.store.callSummary(project(request), stringValue(decision.call.id)),
    result: decision.result
  })
  for (const decision of ['approve', 'reject', 'cancel'] as const) {
    route('POST', `/api/v1/calls/:call_id/${decision}`, (request) => {
      const projectId = project(request)
      const callId = param(request, 'call_id')
      const revision = expectedRevision(body(request).expected_revision)
      if (decision === 'cancel') {
        return { data: decisionResponse(request, dependencies.runtime(projectId).calls.cancel(projectId, callId, revision)) }
      }
      const result = dependencies.store.decideCall(projectId, callId, decision, revision)
      if (result.call.state === 'QUEUED') dependencies.runtime(projectId).calls.dispatch(projectId, callId)
      return { data: decisionResponse(request, result) }
    })
  }
  route('POST', '/api/v1/calls/:call_id/answer', (request) => {
    const projectId = project(request)
    const callId = param(request, 'call_id')
    const result = dependencies.store.answerCall(projectId, callId, expectedRevision(body(request).expected_revision), jsonValue(body(request).answer))
    if (result.call.state === 'QUEUED') dependencies.runtime(projectId).calls.dispatch(projectId, callId)
    return { data: decisionResponse(request, result) }
  })
  route('GET', '/api/v1/results/:result_id', (request) => ({ data: dependencies.store.resultDocument(project(request), param(request, 'result_id')) }))
  route('POST', '/api/v1/results/:result_id/include', (request, reply) => reply.status(201).send({
    data: dependencies.store.includeResult(
      project(request),
      param(request, 'result_id'),
      text(body(request).agent_id, 'agent_id'),
      expectedRevision(body(request).expected_context_revision)
    )
  }))
  route('POST', '/api/v1/calls/file-history', async (request) => {
    const projectId = project(request)
    const callIds = [...new Set(strings(body(request).call_ids, 'call_ids'))]
    if (callIds.length === 0) fail('INVALID_INPUT', 400, 'call_ids must not be empty.')
    const workspaceIds = new Set(callIds.map((callId) => {
      const value = dependencies.store.getCall(projectId, callId).workspace_id
      if (typeof value !== 'string') fail('DATABASE_CORRUPT', 503, 'A Call is missing its Workspace.')
      return value
    }))
    if (workspaceIds.size > 1) fail('INVALID_INPUT', 400, 'call_ids must all belong to one Workspace.')
    const workspaceId = [...workspaceIds][0] ?? ''
    const workspacePaths = dependencies.store.projectWorkspacePaths(projectId, workspaceId)
    const previewPath = optionalText(body(request).preview_path, 'preview_path', 4096)
    if (previewPath !== undefined && callIds.length !== 1) fail('INVALID_INPUT', 400, 'A file preview requires a single Call.')
    return { data: await (dependencies.executorRouter?.workspace(projectId, workspaceId) ?? dependencies.executor).describeCallHistory(workspaceId, callIds, workspacePaths, false, previewPath) }
  })

  route('GET', '/api/v1/snapshot', (request) => {
    const projectId = project(request)
    const snapshot = dependencies.store.snapshot(projectId, dependencies.config.current.config.snapshot.maxRuntimeEntities)
    const meta = runtimeMeta(dependencies, projectId)
    return {
      data: {
        instance_epoch: dependencies.events.instanceEpoch,
        state_revision: String(dependencies.store.stateRevision()),
        generated_at: new Date().toISOString(),
        ...meta,
        ...snapshot
      },
      meta
    }
  })
  route('GET', '/api/v1/events', async (request, reply) => streamEvents(dependencies, context(request), reply))
  route('GET', '/api/v1/runtime/diagnostics', () => ({
    data: {
      readiness: dependencies.ready(),
      config: configMeta(dependencies),
      state_revision: dependencies.store.stateRevision(),
      storage: storageStats(),
      observability: dependencies.observability.status(),
      authorization: dependencies.authorizationStatus?.() ?? null
    }
  }))
  route('GET', '/api/v1/runtime/logs', (request) => {
    const limit = page(request).limit
    return { data: recordWindow(dependencies.observability.logs(limit), limit) }
  })
  route('GET', '/api/v1/runtime/agent-ops', (request) => {
    const limit = page(request).limit
    return { data: recordWindow(dependencies.observability.agentOps(limit), limit) }
  })
  route('GET', '/api/v1/runtime/traces', (request) => {
    const limit = page(request).limit
    return { data: recordWindow(dependencies.observability.traces(limit), limit) }
  })
  route('GET', '/api/v1/runtime/metrics', (_request, reply) => reply.type('text/plain; version=0.0.4').send(dependencies.observability.metrics()))
  route('GET', '/api/v1/runtime/operations', (request) => ({
    data: { calls: dependencies.store.listCalls(project(request), { limit: dependencies.config.current.config.snapshot.pageSizeMax }, { state: 'RUNNING' }) }
  }))
  route('POST', '/api/v1/runtime/maintenance/run', async (request) => {
    const projectId = project(request)
    const before = optionalText(body(request).before, 'before') ?? new Date().toISOString()
    const purged = await commitPurge(dependencies.executorRouter ?? dependencies.executor, stateId => {
      dependencies.pair.validateAuthority(requestAuthority(request), 'runtime.manage', projectId)
      return dependencies.store.purgeArchived(projectId, before, stateId)
    })
    const files = await applyPurge(projectId, dependencies.store, dependencies.artifacts, dependencies.executorRouter ?? dependencies.executor)
    return { data: { purged_tasks: purged.purged_tasks, orphaned_artifact_paths: purged.orphaned_artifact_paths, files } }
  })
  route('GET', '/api/v1/runtime/storage', () => ({ data: storageStats() }))
}
