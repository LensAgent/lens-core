import { ownEntry } from '../../config/lookup.js'
import { expectedRevision, jsonValue, optionalText, text } from '../../core/codec.js'
import { fail, type Json } from '../../core/domain.js'
import { roleCapabilityIds } from '../../runtime/agent-defaults.js'
import { resolveReasoningEffort } from '../../runtime/profile.js'
import type { Document } from '../../store/store.js'
import { body, param, queryRevision, strings, stringValue } from '../helpers.js'
import { requestRole } from './projects.js'
import type { Dependencies, RouteKit } from '../types.js'

export function registerAgentRoutes(kit: RouteKit): void {
  const { dependencies, route, project, requestAuthority, page, ingressCommand, replyClientSignal } = kit

  route('GET', '/api/v1/agents/:agent_id', (request) => ({ data: dependencies.store.agentDetail(project(request), param(request, 'agent_id')) }))
  route('PATCH', '/api/v1/agents/:agent_id', (request) => {
    const input = body(request)
    const projectId = project(request)
    const agentId = param(request, 'agent_id')
    const current = dependencies.store.getAgent(projectId, agentId)
    const model = optionalText(input.model_reference, 'model_reference') ?? stringValue(current.model)
    const effort = optionalText(input.model_reasoning_effort, 'model_reasoning_effort') ?? stringValue(current.model_reasoning_effort)
    dependencies.models.resolve(model)
    resolveReasoningEffort(dependencies.config.current.config, model, effort)
    const preset = optionalText(input.policy_preset, 'policy_preset') ?? stringValue(current.policy_preset)
    if (ownEntry(dependencies.config.current.config.policyPresets, preset) === undefined) fail('POLICY_PRESET_MISSING', 409, 'The selected Policy preset does not exist.')
    return {
      data: dependencies.store.updateAgent(projectId, agentId, expectedRevision(input.expected_revision), {
        name: optionalText(input.name, 'name', 256) ?? stringValue(current.name),
        model,
        modelReasoningEffort: effort,
        policyPreset: preset
      })
    }
  })
  route('POST', '/api/v1/agents/:agent_id/messages', (request, reply) => {
    const projectId = project(request)
    const agentId = param(request, 'agent_id')
    const content = text(body(request).text, 'text')
    const command = ingressCommand(request, 'message.create', { agent_id: agentId, content }, 'MESSAGE_REQUEST_KEY_REQUIRED')
    const created = dependencies.store.enqueueMessage(projectId, agentId, content, undefined, command)
    dependencies.runtime(projectId).agents.wake(projectId, agentId)
    return reply.status(202).send({ data: created })
  })
  route('GET', '/api/v1/agents/:agent_id/side-questions', (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    return { data: dependencies.store.listSideQuestions(project(request), param(request, 'agent_id')) }
  })
  route('POST', '/api/v1/agents/:agent_id/side-questions', (request, reply) => {
    const projectId = project(request)
    const agentId = param(request, 'agent_id')
    const question = text(body(request).text, 'text')
    const command = ingressCommand(request, 'side_question.create', { agent_id: agentId, question }, 'SIDE_QUESTION_REQUEST_KEY_REQUIRED')
    const replay = dependencies.store.ingressReplay(command)
    if (replay !== null) return reply.status(201).send({ data: replay })
    const source = dependencies.store.getAgent(projectId, agentId)
    const model = stringValue(source.model)
    dependencies.models.resolve(model)
    resolveReasoningEffort(dependencies.config.current.config, model, stringValue(source.model_reasoning_effort))
    const created = dependencies.store.createSideQuestion(projectId, agentId, question, command)
    dependencies.runtime(projectId).agents.wake(projectId, stringValue(created.agent_id))
    return reply.status(201).send({ data: created })
  })
  route('POST', '/api/v1/agents/:agent_id/side-questions/:side_agent_id/include', (request, reply) => {
    const projectId = project(request)
    const agentId = param(request, 'agent_id')
    const sideAgentId = param(request, 'side_agent_id')
    const command = ingressCommand(request, 'side_question.include', { agent_id: agentId, side_agent_id: sideAgentId }, 'SIDE_QUESTION_INCLUDE_KEY_REQUIRED')
    const created = dependencies.store.includeSideQuestion(projectId, agentId, sideAgentId, command)
    dependencies.runtime(projectId).agents.wake(projectId, agentId)
    return reply.status(202).send({ data: created })
  })
  route('POST', '/api/v1/agents/:agent_id/cancel', (request) => {
    const background = request.body == null ? undefined : body(request).cancel_background
    if (background !== undefined && typeof background !== 'boolean') fail('INVALID_INPUT', 400, 'cancel_background must be boolean.')
    const projectId = project(request)
    dependencies.runtime(projectId).agents.cancel(projectId, param(request, 'agent_id'), background === true)
    return { data: { ok: true } }
  })
  route('POST', '/api/v1/agents/:agent_id/retry', (request, reply) => {
    const projectId = project(request)
    const agentId = param(request, 'agent_id')
    const input = request.body === undefined ? {} : body(request)
    const expected = input.failed_run_id === undefined && input.expected_failed_run_revision === undefined ? undefined
      : { id: text(input.failed_run_id, 'failed_run_id'), revision: expectedRevision(input.expected_failed_run_revision) }
    const run = dependencies.store.retryAgent(projectId, agentId, requestAuthority(request), expected)
    dependencies.runtime(projectId).agents.wake(projectId, agentId)
    return reply.status(202).send({ data: run })
  })
  route('GET', '/api/v1/messages/:message_id', (request) => ({ data: dependencies.store.getMessage(project(request), param(request, 'message_id')) }))
  route('GET', '/api/v1/pending-messages/:pending_message_id', (request) => ({ data: dependencies.store.getPending(project(request), param(request, 'pending_message_id')) }))
  route('GET', '/api/v1/agents/:agent_id/pending-messages', (request) => ({ data: dependencies.store.listPending(project(request), param(request, 'agent_id'), page(request)) }))
  route('PATCH', '/api/v1/pending-messages/:pending_message_id', (request) => ({ data: dependencies.store.updatePending(project(request), param(request, 'pending_message_id'), expectedRevision(body(request).expected_revision), text(body(request).text, 'text')) }))
  route('DELETE', '/api/v1/pending-messages/:pending_message_id', (request) => {
    dependencies.store.deletePending(project(request), param(request, 'pending_message_id'), queryRevision(request))
    return { data: { ok: true } }
  })
  route('POST', '/api/v1/agents/:agent_id/pending-messages/reorder', (request) => ({ data: dependencies.store.reorderPending(project(request), param(request, 'agent_id'), strings(body(request).ids, 'ids')) }))

  route('GET', '/api/v1/agents/:agent_id/todos', (request) => {
    const agentId = param(request, 'agent_id')
    const todo = dependencies.store.getTodo(project(request), agentId)
    if (todo === null) return { data: { agent_id: agentId, items: [], revision: 0, updated_at: null } }
    return { data: { ...todo, items: (todo.items as readonly Document[]).map(({ content, status }) => ({ step: content, status })) } }
  })
  route('GET', '/api/v1/agents/:agent_id/capabilities', (request) => {
    const projectId = project(request)
    const agentId = param(request, 'agent_id')
    const registry = dependencies.runtime(projectId).registry
    const attempt = dependencies.store.activeAttemptCapabilities(projectId, agentId)
    return {
      data: dependencies.store.listCapabilities(projectId, agentId).map(assignment => {
        const capabilityId = stringValue(assignment.capability_id)
        const definition = registry.find(capabilityId)
        return {
          ...assignment, discovered: definition !== undefined, available: definition !== undefined && registry.available(capabilityId),
          load_mode: definition?.loadMode ?? null, in_current_attempt: attempt === null ? null : attempt.capabilityIds.includes(capabilityId),
          current_attempt_id: attempt?.attemptId ?? null
        }
      })
    }
  })
  route('POST', '/api/v1/agents/:agent_id/capabilities/refresh', async (request) => {
    const projectId = project(request)
    await dependencies.runtime(projectId).ensureSkills()
    return { data: refreshCapabilities(dependencies, projectId, param(request, 'agent_id')) }
  })
  route('POST', '/api/v1/agents/:agent_id/capabilities/load', (request) => ({ data: dependencies.store.setCapabilityLoaded(project(request), param(request, 'agent_id'), text(body(request).capability_id, 'capability_id'), true) }))
  route('POST', '/api/v1/agents/:agent_id/capabilities/unload', (request) => ({ data: dependencies.store.setCapabilityLoaded(project(request), param(request, 'agent_id'), text(body(request).capability_id, 'capability_id'), false) }))
  route('GET', '/api/v1/agents/:agent_id/capabilities/:capability_id', (request) => {
    const projectId = project(request)
    const capabilityId = param(request, 'capability_id')
    return { data: { assignment: dependencies.store.getCapabilityAssignment(projectId, param(request, 'agent_id'), capabilityId), definition: dependencies.runtime(projectId).registry.get(capabilityId) } }
  })

  route('POST', '/api/v1/agents/:agent_id/subagents', async (request, reply) => {
    const projectId = project(request)
    const parentId = param(request, 'agent_id')
    const input = body(request)
    const defaults = requestRole(dependencies.config.current.config, 'subagent', input)
    const message = optionalText(input.message ?? input.initial_message, 'message')
    const name = text(input.name, 'name', 256)
    const command = ingressCommand(request, 'subagent.create', {
      parent_agent_id: parentId,
      name,
      model: defaults.model,
      model_reasoning_effort: defaults.modelReasoningEffort,
      policy_preset: defaults.policyPreset,
      focus: typeof input.focus === 'string' ? input.focus : null,
      fork_context: jsonValue(input.fork_context),
      initial_prompt: optionalText(input.initial_prompt, 'initial_prompt') ?? null,
      message: message ?? null
    }, 'IDEMPOTENCY_KEY_INVALID')
    const forkContext = input.fork_context
    if (forkContext !== 'full' && forkContext !== 'compact' && forkContext !== 'none') fail('INVALID_INPUT', 400, 'fork_context is required.')
    const created = await dependencies.runtime(projectId).agents.createSubagent(projectId, {
      parentAgentId: parentId,
      name,
      forkContext,
      model: defaults.model,
      modelReasoningEffort: defaults.modelReasoningEffort,
      ...(typeof input.initial_prompt === 'string' ? { initialPrompt: input.initial_prompt } : {}),
      ...(typeof input.focus === 'string' ? { compactFocus: input.focus } : {}),
      ...(message === undefined ? {} : { initialMessage: message }),
      ingress: command
    }, replyClientSignal(request, reply))
    return reply.status(201).send({ data: created })
  })
  route('POST', '/api/v1/agents/:agent_id/subagent-messages', (request, reply) => {
    const projectId = project(request)
    const parentId = param(request, 'agent_id')
    const input = body(request)
    const target = text(input.target_agent_id, 'target_agent_id')
    const content = text(input.message, 'message')
    const command = ingressCommand(request, 'subagent.message', { parent_agent_id: parentId, target_agent_id: target, content }, 'IDEMPOTENCY_KEY_INVALID')
    const result = dependencies.store.enqueueSubagentMessage(projectId, parentId, target, content, command)
    dependencies.runtime(projectId).agents.wake(projectId, target)
    return reply.status(202).send({ data: result })
  })
}

function refreshCapabilities(dependencies: Dependencies, projectId: string, agentId: string): readonly Readonly<Record<string, Json>>[] {
  const agent = dependencies.store.getAgent(projectId, agentId)
  const role = agent.parent_agent_id === null ? dependencies.config.current.config.roles.agent : dependencies.config.current.config.roles.subagent
  const presetName = stringValue(agent.policy_preset)
  const policies = ownEntry(dependencies.config.current.config.policyPresets, presetName)?.capabilities ?? {}
  const current = dependencies.store.listCapabilities(projectId, agentId)
  const currentById = new Map(current.map(entry => [stringValue(entry.capability_id), entry]))
  const registry = dependencies.runtime(projectId).registry
  const capabilityIds = roleCapabilityIds(role, registry, dependencies.store, projectId)
  const capabilities = Object.fromEntries(capabilityIds.map((capabilityId) => {
    const definition = registry.get(capabilityId)
    const existing = currentById.get(capabilityId)
    const existingPolicy = typeof existing?.policy === 'string' ? existing.policy : undefined
    return [capabilityId, ownEntry(policies, capabilityId) ?? existingPolicy ?? (definition.effect === 'read_only' ? 'read_only' : 'ask')]
  }))
  const loaded = Object.keys(capabilities).filter((capabilityId) => {
    const existing = currentById.get(capabilityId)
    return existing?.loaded === true || registry.get(capabilityId).loadMode === 'eager'
  })
  return dependencies.store.replaceCapabilities(projectId, agentId, capabilities, loaded)
}
