import { expectedRevision, optionalText, text } from '../../core/codec.js'
import { fail } from '../../core/domain.js'
import { resolveReasoningEffort } from '../../runtime/profile.js'
import type { Document } from '../../store/store.js'
import { batchRead, body, pageDirection, param, queryRevision, strings, stringValue } from '../helpers.js'
import type { Dependencies, RouteKit } from '../types.js'

export function registerContextRoutes(kit: RouteKit): void {
  const { dependencies, route, project, requestAuthority, page, replyClientSignal } = kit

  route('GET', '/api/v1/agents/:agent_id/context', (request) => ({ data: dependencies.store.listContext(project(request), param(request, 'agent_id'), page(request), pageDirection(request)) }))
  route('GET', '/api/v1/context/:context_item_id', (request) => ({ data: dependencies.store.getContextItem(project(request), param(request, 'context_item_id')) }))
  route('PATCH', '/api/v1/context/:context_item_id', (request) => ({ data: dependencies.store.updateContextItem(project(request), param(request, 'context_item_id'), expectedRevision(body(request).expected_revision), text(body(request).body_text, 'body_text')) }))
  route('GET', '/api/v1/agents/:agent_id/context/override-targets', (request) => ({ data: dependencies.store.contextSource(project(request), param(request, 'agent_id')).items }))
  route('GET', '/api/v1/agents/:agent_id/context-overrides', (request) => ({ data: dependencies.store.listOverrides(project(request), param(request, 'agent_id'), page(request)) }))
  route('POST', '/api/v1/context-overrides', (request, reply) => reply.status(201).send({
    data: dependencies.store.createOverride(
      project(request),
      text(body(request).agent_id, 'agent_id'),
      text(body(request).target_kind, 'target_kind'),
      text(body(request).target_id, 'target_id'),
      text(body(request).instructions, 'instructions'),
      body(request).expected_context_revision === undefined ? undefined : expectedRevision(body(request).expected_context_revision)
    )
  }))
  route('GET', '/api/v1/context-overrides/:context_override_id', (request) => ({ data: dependencies.store.getOverride(project(request), param(request, 'context_override_id')) }))
  route('PUT', '/api/v1/context-overrides/:context_override_id', (request) => ({ data: dependencies.store.updateOverride(project(request), param(request, 'context_override_id'), expectedRevision(body(request).expected_revision), text(body(request).instructions, 'instructions')) }))
  route('DELETE', '/api/v1/context-overrides/:context_override_id', (request) => {
    dependencies.store.deleteOverride(project(request), param(request, 'context_override_id'), queryRevision(request))
    return { data: { ok: true } }
  })
  route('POST', '/api/v1/agents/:agent_id/context/visibility', (request) => ({
    data: dependencies.store.setContextVisibility(project(request), param(request, 'agent_id'), strings(body(request).turn_group_ids, 'turn_group_ids'), body(request).visible === true, expectedRevision(body(request).expected_context_revision))
  }))
  route('POST', '/api/v1/agents/:agent_id/context/reorder', (request) => ({
    data: dependencies.store.reorderContext(project(request), param(request, 'agent_id'), strings(body(request).ordered_turn_group_ids, 'ordered_turn_group_ids'), expectedRevision(body(request).expected_context_revision))
  }))
  route('POST', '/api/v1/agents/:agent_id/context/projection/reset', (request) => ({
    data: dependencies.store.resetProjection(
      project(request),
      param(request, 'agent_id'),
      expectedRevision(body(request).expected_context_revision),
      body(request).stages === undefined ? undefined : strings(body(request).stages, 'stages')
    )
  }))
  route('POST', '/api/v1/agents/:agent_id/context/preview', (request) => {
    const projectId = project(request)
    const agentId = param(request, 'agent_id')
    const agent = dependencies.store.getAgent(projectId, agentId)
    const model = dependencies.models.resolve(stringValue(agent.model))
    if (agent.context_revision !== expectedRevision(body(request).expected_context_revision)) fail('REVISION_CONFLICT', 409, 'The Context changed before preview.')
    const source = dependencies.store.contextSource(projectId, agentId)
    return { data: dependencies.runtime(projectId).context.prepareSource(source, dependencies.config.current.config, model.contextWindowTokens, model.profile) }
  })
  route('GET', '/api/v1/agents/:agent_id/context/idle-compaction', (request) => ({ data: idleCompactionStatus(dependencies, project(request), param(request, 'agent_id')) }))
  route('PUT', '/api/v1/agents/:agent_id/context/idle-compaction', (request) => {
    const projectId = project(request)
    const agentId = param(request, 'agent_id')
    const input = body(request)
    if (typeof input.enabled !== 'boolean') fail('INVALID_INPUT', 400, 'enabled must be a boolean.')
    const authority = requestAuthority(request)
    if (input.enabled) dependencies.pair.validateAuthority(authority, 'run.start', projectId)
    dependencies.store.setIdleCompaction(projectId, agentId, input.enabled, expectedRevision(input.expected_revision), authority)
    if (!input.enabled) dependencies.runtime(projectId).agents.cancelIdleCompaction(projectId, agentId)
    return { data: idleCompactionStatus(dependencies, projectId, agentId) }
  })
  route('POST', '/api/v1/agents/:agent_id/context/compact', async (request, reply) => {
    const projectId = project(request)
    return {
      data: await dependencies.runtime(projectId).agents.compact(
        projectId,
        param(request, 'agent_id'),
        expectedRevision(body(request).expected_context_revision),
        optionalText(body(request).focus, 'focus'),
        replyClientSignal(request, reply),
        requestAuthority(request)
      )
    }
  })
  route('POST', '/api/v1/agents/:agent_id/context/fork', (request, reply) => {
    const projectId = project(request)
    const agentId = param(request, 'agent_id')
    const source = dependencies.store.getAgent(projectId, agentId)
    const input = body(request)
    const model = optionalText(input.model_reference, 'model_reference') ?? stringValue(source.model)
    const effort = optionalText(input.model_reasoning_effort, 'model_reasoning_effort') ?? stringValue(source.model_reasoning_effort)
    dependencies.models.resolve(model)
    resolveReasoningEffort(dependencies.config.current.config, model, effort)
    return reply.status(201).send({
      data: dependencies.store.createContextFork(projectId, agentId, {
        throughTurnGroupId: text(input.through_turn_group_id, 'through_turn_group_id'),
        expectedContextRevision: expectedRevision(input.expected_context_revision),
        name: text(input.name, 'name', 256),
        model,
        modelReasoningEffort: effort
      })
    })
  })
  route('GET', '/api/v1/agents/:agent_id/context/turn-groups', (request) => ({ data: dependencies.store.listTurnGroups(project(request), param(request, 'agent_id'), page(request)) }))
  route('GET', '/api/v1/agents/:agent_id/context/turn-groups/:turn_group_id/effects', (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    return { data: dependencies.store.turnSideEffects(project(request), param(request, 'agent_id'), param(request, 'turn_group_id'), page(request)) }
  })
  route('GET', '/api/v1/agents/:agent_id/context/projection/decisions', (request) => ({ data: dependencies.store.listProjectionDecisions(project(request), param(request, 'agent_id'), page(request)) }))
  route('GET', '/api/v1/agents/:agent_id/context/working', (request) => ({ data: dependencies.store.workingContext(project(request), param(request, 'agent_id')) }))
  route('GET', '/api/v1/context/:context_item_id/sources', (request) => ({ data: dependencies.store.compactionSources(project(request), param(request, 'context_item_id')) }))

  route('POST', '/api/v1/context-items/batch', (request) => ({ data: batchRead(request, 'context_item_ids', (id) => dependencies.store.getContextItem(project(request), id), dependencies) }))
  route('POST', '/api/v1/messages/batch', (request) => ({ data: batchRead(request, 'message_ids', (id) => dependencies.store.getMessage(project(request), id), dependencies) }))
  route('POST', '/api/v1/results/batch', (request) => ({ data: batchRead(request, 'result_ids', (id) => dependencies.store.resultDocument(project(request), id), dependencies) }))
  route('POST', '/api/v1/calls/batch', (request) => ({ data: batchRead(request, 'call_ids', (id) => dependencies.store.callDetail(project(request), id), dependencies) }))
}

function idleCompactionStatus(dependencies: Dependencies, projectId: string, agentId: string): Document {
  const idle = dependencies.config.current.config.compaction?.idle
  return {
    ...dependencies.store.idleCompactionStatus(projectId, agentId),
    global_enabled: idle?.enabled === true,
    idle_ms: idle?.idleMs ?? 600_000,
    threshold_percent: idle?.thresholdPercent ?? 70
  }
}
