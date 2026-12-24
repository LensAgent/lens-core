import type { FastifyReply, FastifyRequest, HTTPMethods, RouteHandlerMethod } from 'fastify'
import type { ConfigFiles } from '../config/files.js'
import type { ConfigRuntime } from '../config/runtime.js'
import type { Audit } from '../core/audit.js'
import type { PairStore } from '../core/access.js'
import type { Json, TrustedIngress } from '../core/domain.js'
import type { RunAuthority } from '../contracts/authorization.js'
import type { ExecutorClient } from '../adapters/executor.js'
import type { ExecutorRouter } from '../adapters/executor-router.js'
import type { ArtifactStore } from '../runtime/artifacts.js'
import type { EventBus } from '../runtime/events.js'
import type { AiModelGateway } from '../runtime/model.js'
import type { Observability } from '../runtime/observability.js'
import type { ProjectRuntime } from '../runtime/projects.js'
import type { Document, IngressCommand, Store } from '../store/store.js'

export interface Dependencies {
  readonly audit?: Audit
  readonly https?: { readonly key: Buffer; readonly cert: Buffer }
  readonly config: ConfigRuntime
  readonly pair: PairStore
  readonly store: Store
  readonly events: EventBus
  readonly models: AiModelGateway
  readonly artifacts: ArtifactStore
  readonly observability: Observability
  readonly executor: ExecutorClient
  readonly executorRouter?: ExecutorRouter
  readonly localExecutor?: ExecutorClient
  readonly defaultProjectId: string
  readonly runtime: (projectId: string) => ProjectRuntime
  readonly refreshProject: (projectId: string) => void
  readonly ready: () => { readonly mode: 'health_only' | 'full'; readonly blockers: readonly string[] }
  readonly requestShutdown: () => void
  readonly authorizationStatus?: () => Json
  readonly mcpDiscovery?: Readonly<Record<string, { readonly state: 'succeeded' | 'failed'; readonly tool_count: number | null; readonly error_code?: string }>>
  readonly refreshMcp?: (serverId: string) => Promise<number>
}

export interface RequestContext {
  readonly ingress: TrustedIngress
  readonly projectId: string
}

export interface RouteSpec {
  readonly method: string
  readonly path: string
}

export type RouteRegistrar = (method: HTTPMethods, path: string, handler: RouteHandlerMethod) => void

export interface RouteKit {
  readonly dependencies: Dependencies
  readonly route: RouteRegistrar
  readonly specs: readonly RouteSpec[]
  readonly files: () => ConfigFiles
  readonly context: (request: FastifyRequest) => RequestContext | undefined
  readonly project: (request: FastifyRequest) => string
  readonly requestAuthority: (request: FastifyRequest) => RunAuthority
  readonly requestTls: (request: FastifyRequest) => boolean
  readonly page: (request: FastifyRequest) => { readonly cursor?: string; readonly limit: number }
  readonly storageStats: () => Document
  readonly ingressCommand: (request: FastifyRequest, operation: string, payload: Json, missingCode: string) => IngressCommand
  readonly endpoint: (value: unknown) => ExecutorClient
  readonly replyClientSignal: (request: FastifyRequest, reply: FastifyReply) => AbortSignal
}
