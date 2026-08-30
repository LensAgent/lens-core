export type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json }

export type CallState = 'queued' | 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled'

export interface Project {
  readonly id: string
  readonly name: string
  readonly archivedAt: string | null
  readonly revision: number
  readonly createdAt: string
  readonly updatedAt: string
}

export interface Workspace {
  readonly id: string
  readonly projectId: string
  readonly name: string
  readonly paths: readonly string[]
  readonly isDefault: boolean
  readonly revision: number
  readonly createdAt: string
  readonly updatedAt: string
}

export interface Task {
  readonly id: string
  readonly projectId: string
  readonly title: string
  readonly archivedAt: string | null
  readonly revision: number
  readonly createdAt: string
  readonly updatedAt: string
}

export interface Agent {
  readonly id: string
  readonly taskId: string
  readonly workspaceId: string
  readonly parentId: string | null
  readonly name: string
  readonly status: 'idle' | 'running' | 'stopped'
  readonly revision: number
  readonly createdAt: string
  readonly updatedAt: string
}

export interface Message {
  readonly id: string
  readonly agentId: string
  readonly role: 'user' | 'assistant' | 'tool' | 'system'
  readonly content: string
  readonly metadata: Json | null
  readonly createdAt: string
}

export interface Call {
  readonly id: string
  readonly projectId: string
  readonly workspaceId: string
  readonly agentId: string | null
  readonly capability: string
  readonly input: Json
  readonly state: CallState
  readonly output: Json | null
  readonly error: string | null
  readonly createdAt: string
  readonly updatedAt: string
}

export interface Change {
  readonly type: 'project' | 'workspace' | 'task' | 'agent' | 'message' | 'call'
  readonly id: string
  readonly action: 'created' | 'updated' | 'deleted'
}

export interface ChangeSet {
  readonly projectId: string
  readonly revision: number
  readonly changes: readonly Change[]
}

export class LensError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
    readonly details: Readonly<Record<string, Json>> = {}
  ) {
    super(message)
    this.name = 'LensError'
  }
}

export function fail(code: string, status: number, message: string, details?: Readonly<Record<string, Json>>): never {
  throw new LensError(code, status, message, details)
}
