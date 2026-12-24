import { jsonValue } from '../core/codec.js'
import { fail, type Json, type ModelResponse, type ModelTool, type Policy } from '../core/domain.js'
import type { ConfigSnapshot } from '../config/runtime.js'
import type { Document, IngressCommand } from '../store/store.js'
import type { CapabilityRegistry } from './capabilities.js'
import { isWaitTool } from './time.js'
import type { AccessPermission, RunAuthority } from '../contracts/authorization.js'

export interface ToolBlock {
  readonly ordinal: number
  readonly providerId: string
  readonly name: string
  readonly arguments: Json
}

export type ShellDiscovery = (projectId: string, workspace: Document, authority: RunAuthority, signal: AbortSignal) => Promise<Json>

export interface StepShells {
  readonly workspaceId: string
  readonly executorId: string
  readonly revision: number
  readonly catalog: Json
}

export interface Sample {
  readonly attemptId: string
  readonly nativeCapabilities: readonly string[]
  readonly text: string
  readonly tools: readonly ToolBlock[]
  readonly response?: ModelResponse
}

export interface PtcState {
  readonly attemptId: string
  readonly stepId: string
  readonly agent: Document
  readonly capabilityIds: readonly string[]
  readonly maxToolCalls: number
  readonly providerCalls: Map<string, string>
  readonly rootCallIds: Set<string>
  authorization?: RunAuthority
  nestedCount: number
}

export interface SubagentCreateInput {
  readonly parentAgentId: string
  readonly name: string
  readonly forkContext: 'full' | 'compact' | 'none'
  readonly model?: string
  readonly modelReasoningEffort?: string
  readonly initialPrompt?: string
  readonly initialMessage?: string
  readonly compactFocus?: string
  readonly ingress?: IngressCommand
  readonly authorization?: RunAuthority
}

export type AuthorizeModel = (projectId: string, stepId: string | null, authorization?: RunAuthority, permission?: AccessPermission) => RunAuthority | undefined

export function buildModelTools(capabilities: readonly Document[], registry: CapabilityRegistry, loadedOnly = true): readonly ModelTool[] {
  const result: ModelTool[] = []
  for (const entry of capabilities) {
    if (loadedOnly && entry.loaded !== true) continue
    const capabilityId = requireString(entry.capability_id)
    if (!registry.available(capabilityId)) continue
    const definition = registry.find(capabilityId)
    if (definition === undefined) {
      if (capabilityId.startsWith('skill:')) continue
      fail('CAPABILITY_MANIFEST_CHANGED', 409, `Assigned capability ${capabilityId} is no longer registered.`)
    }
    if (definition.kind === 'skill') continue
    result.push({
      id: definition.id,
      description: definition.description,
      inputSchema: jsonValue(definition.inputSchema) as Readonly<Record<string, Json>>,
      ...(definition.outputSchema === undefined ? {} : { outputSchema: jsonValue(definition.outputSchema) as Readonly<Record<string, Json>> })
    })
  }
  return result.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
}

export function selectNativeTools(tools: readonly ModelTool[], registry: CapabilityRegistry, config: ConfigSnapshot['config'], authority?: RunAuthority): readonly ModelTool[] {
  // Disclosure follows assignments, not loading. Discovery only extends the
  // next attempt's executable set and must not rewrite the native tool prefix.
  if (!tools.some((entry) => entry.id === 'programmatic_tool_run')) return tools
  const native = config.localPtc?.nativeCapabilities
  // Operators can write files even when the default full-access program bridge is unavailable.
  const directFiles = authority?.permissions.includes('file.write') && !authority.permissions.includes('host.full_access')
  return tools.filter((entry) => entry.id === 'programmatic_tool_run' || entry.id === 'view_image' ||
    entry.id === 'todo_read' || entry.id === 'todo_update' ||
    (native === undefined
      ? registry.get(entry.id).loadMode === 'eager' || (directFiles && (entry.id === 'edit_file' || entry.id === 'patch_file'))
      : native.includes(entry.id)))
}

export function waitForFlush(flush: Promise<void>, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  return new Promise<void>((resolve, reject) => {
    const abort = (): void => {
      signal.removeEventListener('abort', abort)
      reject(signal.reason instanceof Error ? signal.reason : new Error('Idle Compaction was cancelled.'))
    }
    signal.addEventListener('abort', abort, { once: true })
    void flush.then(() => {
      signal.removeEventListener('abort', abort)
      resolve()
    }, (error: unknown) => {
      signal.removeEventListener('abort', abort)
      reject(error instanceof Error ? error : new Error('Event Log flush failed.'))
    })
  })
}

export function modelCandidates(primary: string, routing: ConfigSnapshot['config']['roles']['agent']['providerRouting']): string[] {
  return [...Array.from({ length: routing.retryMaxAttempts }, () => primary), ...routing.fallback]
}

export function policyValue(value: Json | undefined): Policy {
  if (value === 'read_only' || value === 'workspace_write' || value === 'external' || value === 'ask' || value === 'auto_approve' || value === 'full_access') return value
  fail('DATABASE_CORRUPT', 503, 'Capability policy is invalid.')
}

export function requireString(value: Json | undefined): string {
  if (typeof value !== 'string') fail('DATABASE_CORRUPT', 503, 'A runtime field is invalid.')
  return value
}

export function requireStrings(value: Json | undefined): readonly string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) fail('DATABASE_CORRUPT', 503, 'Workspace paths are invalid.')
  return value as readonly string[]
}

/**
 * The documented error code for a failure. `RUNTIME_FAILED` is the catch-all and is not in 07's taxonomy;
 * it was answering for a missing API key, an untrusted TLS chain, the wrong auth header, an unsupported
 * reasoning effort and a Provider-rejected Tool block alike, so the one thing the reader could see said
 * nothing about any of them.
 *
 * An AI SDK error carries its kind on `name` rather than `code`, which is why it fell through to the
 * catch-all. A rejected request is `MODEL_STREAM_FAILED` (07: Provider stream failed, 502).
 */
export function errorCode(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string') return error.code
  if (isProviderError(error)) return 'MODEL_STREAM_FAILED'
  return 'RUNTIME_FAILED'
}

function isProviderError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const name = 'name' in error && typeof error.name === 'string' ? error.name : ''
  return name.startsWith('AI_')
}

/**
 * What the failure said, for `RunDetail.error.message`. The Provider's own text is the part that makes a
 * failure actionable -- "The format of the value at messages.27.content.0.toolUse.input is invalid" names
 * the fault, where `RUNTIME_FAILED` named nothing.
 *
 * Bounded, and never the whole error object: an AI SDK error can carry the entire request body, which
 * includes the Context and could include an API key from the request headers.
 */
export function errorReason(error: unknown): string | null {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : null
  if (message === null) return null
  const trimmed = message.trim()
  return trimmed.length === 0 ? null : trimmed.slice(0, 500)
}

export function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value))
}

export function isContextLimitError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /context.{0,20}(?:length|limit|window)|too many tokens|input.{0,20}too long/i.test(message)
}

export function jsonObject(value: Json | undefined): value is Readonly<Record<string, Json>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function businessInput(input: Json): Json {
  if (!jsonObject(input) || !('timeout_ms' in input)) return input
  const args = { ...input }
  delete args.timeout_ms
  return args
}

export function toolTimeout(input?: Json): number {
  if (!jsonObject(input) || !('timeout_ms' in input)) return -1
  return typeof input.timeout_ms === 'number' ? input.timeout_ms : NaN
}

export function wrapInput(schema: object): boolean {
  return 'properties' in schema && typeof schema.properties === 'object' && schema.properties !== null && 'timeout_ms' in schema.properties
}

export function withExecutionOptions(tool: ModelTool): ModelTool {
  if (isWaitTool(tool.id)) return tool
  // MCP tools can own a timeout_ms business field. Preserve the original schema inside arguments.
  const schema = wrapInput(tool.inputSchema) ? { type: 'object', required: ['arguments'], additionalProperties: false,
    properties: { arguments: tool.inputSchema } } : tool.inputSchema
  const properties = schema.properties
  return { ...tool, inputSchema: { ...schema, properties: {
    ...(jsonObject(properties) ? properties : {}),
    timeout_ms: { type: 'integer', description: 'Wait only. Omitted or negative waits until done, positive counts ms from execution start (after approval and queueing), 0 returns a background call_id immediately.' }
  } } }
}
