import { once } from 'node:events'
import type { FastifyReply } from 'fastify'
import { fail, type Json, type RuntimeEvent } from '../core/domain.js'
import { jsonObject, runtimeMeta } from './helpers.js'
import type { Dependencies, RequestContext } from './types.js'

export async function streamEvents(dependencies: Dependencies, context: RequestContext | undefined, reply: FastifyReply): Promise<void> {
  if (context === undefined) fail('TRUSTED_INGRESS_REQUIRED', 500, 'Trusted ingress is missing.')
  if (reply.raw.destroyed || reply.request.socket.destroyed) return
  const configReader = context.ingress.authorization?.permissions.includes('config.read') === true
  const subscription = dependencies.events.subscribe(context.ingress.clientId, context.projectId, configReader)
  const controller = new AbortController()
  const abort = (): void => controller.abort()
  reply.raw.once('close', abort)
  reply.raw.once('error', abort)
  const streamSignal = AbortSignal.any([controller.signal, subscription.signal])
  const drain = async (): Promise<void> => {
    if (reply.raw.writableNeedDrain) {
      await once(reply.raw, 'drain', {
        signal: AbortSignal.any([streamSignal, AbortSignal.timeout(dependencies.config.current.config.sse.heartbeatIntervalMs)])
      })
    }
    streamSignal.throwIfAborted()
  }
  let sequence = 0
  const send = (kind: RuntimeEvent['type'], data: Json): void => {
    sequence += 1
    const envelope = {
      kind,
      sequence,
      subscription_id: subscription.id,
      instance_epoch: dependencies.events.instanceEpoch,
      occurred_at: new Date().toISOString()
    }
    const value = jsonObject(data) ? { ...envelope, ...data, kind, sequence } : { data, ...envelope }
    reply.raw.write(`id: ${sequence}\nevent: ${kind}\ndata: ${JSON.stringify(value)}\n\n`)
  }
  let heartbeat: NodeJS.Timeout | undefined
  try {
    reply.hijack()
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      'connection': 'keep-alive',
      'x-accel-buffering': 'no',
      'x-content-type-options': 'nosniff'
    })
    send('runtime.notice', {
      code: 'subscription.ready',
      subscription_id: subscription.id,
      instance_epoch: dependencies.events.instanceEpoch,
      state_revision: String(dependencies.store.stateRevision()),
      ...runtimeMeta(dependencies, context.projectId)
    })
    heartbeat = setInterval(() => {
      if (reply.raw.writableNeedDrain || streamSignal.aborted) return
      try {
        send('runtime.notice', {
          code: 'heartbeat',
          state_revision: String(dependencies.store.stateRevision()),
          ...runtimeMeta(dependencies, context.projectId)
        })
      } catch {
        dependencies.observability.record('http', 'sse', 'failed', 0, { error_code: 'SSE_HEARTBEAT_FAILED' })
        abort()
      }
    }, dependencies.config.current.config.sse.heartbeatIntervalMs)
    heartbeat.unref()
    for (;;) {
      await drain()
      const event = await subscription.next(streamSignal)
      if (event === null) break
      await drain()
      send(event.type, {
        event_id: event.id,
        project_id: event.projectId,
        state_revision: String(event.stateRevision),
        metadata_revision: String(event.metadataRevision),
        occurred_at: event.occurredAt,
        ...(jsonObject(event.payload) ? event.payload : { payload: event.payload })
      })
    }
  } catch (error) {
    if (!streamSignal.aborted) {
      dependencies.observability.record('http', 'sse', 'failed', 0, {
        error_code: error instanceof Error && error.name === 'TimeoutError' ? 'SSE_BACKPRESSURE_TIMEOUT' : 'SSE_STREAM_FAILED'
      })
    }
  } finally {
    clearInterval(heartbeat)
    subscription.close()
    reply.raw.off('close', abort)
    reply.raw.off('error', abort)
    if (reply.raw.writableNeedDrain) reply.raw.destroy()
    else reply.raw.end()
  }
}
