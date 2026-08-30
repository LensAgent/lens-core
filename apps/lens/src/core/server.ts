import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify'
import { expectedRevision, optionalText, record, text } from './codec.js'
import type { AccessControl } from './access.js'
import { jsonValue, type Config } from './config.js'
import { LensError, fail } from './domain.js'
import type { EventBus } from './events.js'
import { capabilities, type CallRunner } from './execution.js'
import type { Store } from './store.js'

interface Dependencies {
  readonly config: Config
  readonly access: AccessControl
  readonly store: Store
  readonly events: EventBus
  readonly calls: CallRunner
}

export function createServer(dependencies: Dependencies): FastifyInstance {
  const app = Fastify({ logger: false, bodyLimit: 4 * 1024 * 1024 })

  app.setErrorHandler((error, request, reply) => {
    const failure = error instanceof LensError
      ? error
      : new LensError('INTERNAL_ERROR', 500, 'An internal error occurred.')
    void reply.status(failure.status).send({ error: { code: failure.code, message: failure.message, details: failure.details }, requestId: request.id })
  })

  app.addHook('onRequest', (request, _reply, done) => {
    try {
      if (request.url.startsWith('/api/')) dependencies.access.authorize(request.headers)
      done()
    } catch (error) {
      done(error instanceof Error ? error : new Error(String(error)))
    }
  })

  app.get('/health/live', () => ({ data: { status: 'live' } }))
  app.get('/health/ready', () => ({ data: { status: 'ready', revision: dependencies.store.revision() } }))
  app.get('/api/v2/config', () => ({ data: { listen: dependencies.config.listen, database: dependencies.config.database } }))
  app.get('/api/v2/capabilities', () => ({ data: capabilities() }))

  app.get('/api/v2/projects', (request) => ({ data: dependencies.store.listProjects(query(request).archived === 'all') }))
  app.post('/api/v2/projects', (request, reply) => {
    const body = bodyOf(request)
    const paths = pathsOf(body.paths)
    const project = dependencies.store.createProject({ name: text(body.name, 'name', 256), paths })
    return reply.status(201).send({ data: project })
  })
  app.get('/api/v2/projects/:projectId', (request) => ({ data: dependencies.store.getProject(param(request, 'projectId')) }))
  app.patch('/api/v2/projects/:projectId', (request) => {
    const body = bodyOf(request)
    return { data: dependencies.store.updateProject(param(request, 'projectId'), expectedRevision(body.expectedRevision), text(body.name, 'name', 256)) }
  })
  app.post('/api/v2/projects/:projectId/archive', (request) => {
    const body = bodyOf(request)
    return { data: dependencies.store.setProjectArchived(param(request, 'projectId'), expectedRevision(body.expectedRevision), true) }
  })
  app.post('/api/v2/projects/:projectId/restore', (request) => {
    const body = bodyOf(request)
    return { data: dependencies.store.setProjectArchived(param(request, 'projectId'), expectedRevision(body.expectedRevision), false) }
  })

  app.get('/api/v2/projects/:projectId/snapshot', (request) => ({ data: dependencies.store.snapshot(param(request, 'projectId')) }))
  app.get('/api/v2/projects/:projectId/workspaces', (request) => ({ data: dependencies.store.listWorkspaces(param(request, 'projectId')) }))
  app.post('/api/v2/projects/:projectId/workspaces', (request, reply) => {
    const body = bodyOf(request)
    const workspace = dependencies.store.createWorkspace(param(request, 'projectId'), {
      name: text(body.name, 'name', 256),
      paths: pathsOf(body.paths),
      isDefault: body.isDefault === true
    })
    return reply.status(201).send({ data: workspace })
  })
  app.patch('/api/v2/projects/:projectId/workspaces/:workspaceId', (request) => {
    const body = bodyOf(request)
    return { data: dependencies.store.updateWorkspace(param(request, 'projectId'), param(request, 'workspaceId'), expectedRevision(body.expectedRevision), {
      name: text(body.name, 'name', 256), paths: pathsOf(body.paths), isDefault: body.isDefault === true
    }) }
  })

  app.get('/api/v2/projects/:projectId/tasks', (request) => ({ data: dependencies.store.listTasks(param(request, 'projectId'), query(request).archived === 'all') }))
  app.post('/api/v2/projects/:projectId/tasks', (request, reply) => {
    const task = dependencies.store.createTask(param(request, 'projectId'), text(bodyOf(request).title, 'title', 256))
    return reply.status(201).send({ data: task })
  })
  app.get('/api/v2/projects/:projectId/tasks/:taskId', (request) => ({ data: dependencies.store.getTask(param(request, 'projectId'), param(request, 'taskId')) }))
  app.patch('/api/v2/projects/:projectId/tasks/:taskId', (request) => {
    const body = bodyOf(request)
    return { data: dependencies.store.updateTask(param(request, 'projectId'), param(request, 'taskId'), expectedRevision(body.expectedRevision), text(body.title, 'title', 256)) }
  })
  app.post('/api/v2/projects/:projectId/tasks/:taskId/archive', (request) => {
    const body = bodyOf(request)
    return { data: dependencies.store.setTaskArchived(param(request, 'projectId'), param(request, 'taskId'), expectedRevision(body.expectedRevision), true) }
  })
  app.post('/api/v2/projects/:projectId/tasks/:taskId/restore', (request) => {
    const body = bodyOf(request)
    return { data: dependencies.store.setTaskArchived(param(request, 'projectId'), param(request, 'taskId'), expectedRevision(body.expectedRevision), false) }
  })

  app.get('/api/v2/projects/:projectId/tasks/:taskId/agents', (request) => ({ data: dependencies.store.listAgents(param(request, 'projectId'), param(request, 'taskId')) }))
  app.post('/api/v2/projects/:projectId/tasks/:taskId/agents', (request, reply) => {
    const body = bodyOf(request)
    const parentId = optionalText(body.parentId, 'parentId')
    const agent = dependencies.store.createAgent(param(request, 'projectId'), {
      taskId: param(request, 'taskId'),
      workspaceId: text(body.workspaceId, 'workspaceId'),
      ...(parentId === undefined ? {} : { parentId }),
      name: text(body.name, 'name', 256)
    })
    return reply.status(201).send({ data: agent })
  })
  app.get('/api/v2/projects/:projectId/agents/:agentId', (request) => ({ data: dependencies.store.getAgent(param(request, 'projectId'), param(request, 'agentId')) }))
  app.post('/api/v2/projects/:projectId/agents/:agentId/messages', (request, reply) => {
    const body = bodyOf(request)
    const message = dependencies.store.appendMessage(param(request, 'projectId'), param(request, 'agentId'), 'user', text(body.content, 'content'))
    return reply.status(202).send({ data: message })
  })
  app.get('/api/v2/projects/:projectId/agents/:agentId/messages', (request) => ({ data: dependencies.store.listMessages(param(request, 'projectId'), param(request, 'agentId')) }))

  app.get('/api/v2/projects/:projectId/calls', (request) => ({ data: dependencies.store.listCalls(param(request, 'projectId')) }))
  app.post('/api/v2/projects/:projectId/calls', (request, reply) => {
    const body = bodyOf(request)
    const projectId = param(request, 'projectId')
    const agentId = optionalText(body.agentId, 'agentId')
    const call = dependencies.store.createCall(projectId, {
      workspaceId: text(body.workspaceId, 'workspaceId'),
      ...(agentId === undefined ? {} : { agentId }),
      capability: text(body.capability, 'capability', 256),
      input: jsonValue(body.input ?? {})
    })
    dependencies.calls.run(projectId, call.id)
    return reply.status(202).send({ data: call })
  })
  app.get('/api/v2/projects/:projectId/calls/:callId', (request) => ({ data: dependencies.store.getCall(param(request, 'projectId'), param(request, 'callId')) }))
  app.post('/api/v2/projects/:projectId/calls/:callId/cancel', (request) => {
    const projectId = param(request, 'projectId')
    const callId = param(request, 'callId')
    const current = dependencies.store.getCall(projectId, callId)
    if (!['queued', 'running', 'waiting'].includes(current.state)) fail('CALL_STATE_CONFLICT', 409, 'The Call is already terminal.')
    return { data: dependencies.store.transitionCall(projectId, callId, current.state, 'cancelled') }
  })

  app.get('/api/v2/projects/:projectId/events', async (request, reply) => {
    const projectId = param(request, 'projectId')
    dependencies.store.getProject(projectId)
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive'
    })
    const controller = new AbortController()
    request.raw.once('close', () => controller.abort())
    const subscription = dependencies.events.subscribe(projectId)
    reply.raw.write(`event: ready\ndata: ${JSON.stringify({ revision: dependencies.store.revision() })}\n\n`)
    try {
      for (;;) {
        const event = await subscription.next(controller.signal)
        if (event === null) break
        reply.raw.write(`event: ${event.kind}\ndata: ${JSON.stringify(event)}\n\n`)
      }
    } finally {
      subscription.close()
      reply.raw.end()
    }
  })

  app.setNotFoundHandler((_request, reply) => reply.status(404).send({ error: { code: 'ROUTE_NOT_FOUND', message: 'The requested Route does not exist.' } }))
  return app
}

function bodyOf(request: FastifyRequest): Readonly<Record<string, unknown>> {
  return record(request.body, 'body')
}

function param(request: FastifyRequest, name: string): string {
  const value = (request.params as Readonly<Record<string, unknown>>)[name]
  return text(value, name, 256)
}

function pathsOf(value: unknown): readonly string[] {
  if (!Array.isArray(value) || value.length === 0 || value.some((entry) => typeof entry !== 'string' || entry.length === 0)) {
    fail('INVALID_INPUT', 400, 'paths must be a non-empty string array.')
  }
  return value as readonly string[]
}

function query(request: FastifyRequest): Readonly<Record<string, unknown>> {
  return request.query as Readonly<Record<string, unknown>>
}
