export const MCP_PROTOCOL_VERSION = '2026-07-28' as const

export interface McpClientInfo {
  readonly name: string
  readonly version: string
}

export interface McpServerTarget {
  readonly serverId: string
  readonly endpoint: string
  readonly headers: Readonly<Record<string, string>>
}

export interface McpToolDescriptor {
  readonly name: string
  readonly title?: string
  readonly description?: string
  readonly inputSchema: Readonly<Record<string, unknown>>
  readonly outputSchema?: Readonly<Record<string, unknown>>
  readonly annotations?: Readonly<Record<string, unknown>>
}

export interface McpHeaderBinding {
  readonly name: string
  readonly path: readonly string[]
}

export interface McpListToolsResult {
  readonly resultType: 'complete'
  readonly tools: readonly McpToolDescriptor[]
  readonly nextCursor?: string
  readonly ttlMs?: number
  readonly cacheScope?: 'public' | 'private'
}

export interface McpInputRequiredResult {
  readonly resultType: 'input_required'
  readonly inputRequests?: Readonly<Record<string, unknown>>
  readonly requestState?: string
}

export interface McpToolCallResult {
  readonly resultType: 'complete'
  readonly content: readonly Readonly<Record<string, unknown>>[]
  readonly structuredContent?: unknown
  readonly isError?: boolean
}

export interface McpListToolsInput {
  readonly target: McpServerTarget
}

export interface McpCallToolInput {
  readonly target: McpServerTarget
  readonly name: string
  readonly arguments: Readonly<Record<string, unknown>>
  readonly headerBindings?: readonly McpHeaderBinding[]
  readonly inputResponses?: Readonly<Record<string, unknown>>
  readonly requestState?: string
}

export interface McpClientPort {
  listTools(input: McpListToolsInput, signal: AbortSignal): Promise<McpListToolsResult>
  callTool(input: McpCallToolInput, signal: AbortSignal): Promise<McpToolCallResult | McpInputRequiredResult>
}
