import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { dirname, relative, resolve } from 'node:path'
import { Type } from '@sinclair/typebox'
import type {
  AdapterInput,
  AdapterOutput,
  CapabilityAdapter,
  CapabilityDefinition
} from '../../../../../packages/contracts/src/index.js'
import { lensError } from '../../../../../packages/contracts/src/index.js'
import type { FrontendIngress, LensStore } from '../store/store.js'
import { runWorker } from '../execution/worker.js'
import { createCapabilityAdapterManifest } from '../adapters/manifests.js'
import { HarnessConfigSchema } from '../config/schema.js'
import type { StructuredLogRecorder } from '../observability/structured-log.js'
import { budgetCapabilityEntries, type CapabilityRegistry } from './registry.js'

export interface CoreSubagentCreateInput {
  readonly parentAgentId: string
  readonly name: string
  readonly forkContext: 'full' | 'compact' | 'none'
  readonly model?: string
  readonly modelReasoningEffort?: string
  readonly initialPrompt?: string
  readonly initialMessage?: string
  readonly frontendReplay?: FrontendIngress
}

export function registerCoreCapabilities(
  registry: CapabilityRegistry,
  dependencies: {
    readonly store: LensStore
    readonly workspaceRoot: string
    readonly workerSettings?: () => { readonly timeoutMs: number; readonly outputLimitBytes: number }
    readonly capabilityInputSettings?: () => { readonly searchResultMaxTokens: number }
    readonly createSubagent?: (input: CoreSubagentCreateInput) => Promise<Readonly<Record<string, unknown>>>
    readonly logs?: StructuredLogRecorder
  }
): void {
  registry.register(
    capabilitySearchDefinition,
    new CapabilitySearchAdapter(registry, dependencies.store, dependencies.capabilityInputSettings),
    createCapabilityAdapterManifest(capabilitySearchDefinition, HarnessConfigSchema.properties.capabilityInput)
  )
  registry.register(echoDefinition, new EchoAdapter(), createCapabilityAdapterManifest(echoDefinition))
  registry.register(
    fileReadDefinition,
    new FileReadAdapter(dependencies.workspaceRoot),
    createCapabilityAdapterManifest(fileReadDefinition)
  )
  registry.register(
    fileWriteDefinition,
    new FileWriteAdapter(dependencies.workspaceRoot),
    createCapabilityAdapterManifest(fileWriteDefinition)
  )
  registry.register(
    commandRunDefinition,
    new CommandRunAdapter(dependencies.workspaceRoot, dependencies.workerSettings, dependencies.logs),
    createCapabilityAdapterManifest(commandRunDefinition, HarnessConfigSchema.properties.worker)
  )
  registry.register(subagentCreateDefinition, new SubagentCreateAdapter(
    dependencies.store,
    dependencies.createSubagent
  ), createCapabilityAdapterManifest(subagentCreateDefinition))
  registry.register(
    subagentMessageDefinition,
    new SubagentMessageAdapter(dependencies.store),
    createCapabilityAdapterManifest(subagentMessageDefinition)
  )
  registry.register(
    subagentBroadcastDefinition,
    new SubagentBroadcastAdapter(dependencies.store),
    createCapabilityAdapterManifest(subagentBroadcastDefinition)
  )
}

const capabilitySearchDefinition: CapabilityDefinition = {
  id: 'capability_search',
  version: '1.0.0',
  name: 'Capability Search',
  kind: 'tool',
  shortDescription: 'Search and optionally load assigned capabilities.',
  searchHints: ['catalog', 'discover', 'load'],
  loadMode: 'eager',
  modelSurfaces: ['callable_schema'],
  inputSchema: Type.Object(
    {
      query: Type.String({ minLength: 1 }),
      kinds: Type.Optional(Type.Array(Type.Union([
        Type.Literal('command'), Type.Literal('function'), Type.Literal('tool'),
        Type.Literal('mcp'), Type.Literal('skill'), Type.Literal('lsp')
      ]), { uniqueItems: true })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
      load: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { uniqueItems: true }))
    },
    { additionalProperties: false }
  ),
  adapterId: 'core.capability-search',
  effectAnalyzerId: 'core.capability-search',
  concurrencyAnalyzerId: 'core.agent-capabilities',
  defaultAssignment: 'all_new_agents',
  timeoutMs: 5000,
  outputLimitBytes: 262144
}

const echoDefinition: CapabilityDefinition = {
  id: 'system_echo',
  version: '1.0.0',
  name: 'System Echo',
  kind: 'function',
  shortDescription: 'Return text and structured data without external effects.',
  searchHints: ['echo', 'diagnostic'],
  loadMode: 'eager',
  modelSurfaces: ['callable_schema'],
  inputSchema: Type.Object(
    { text: Type.String(), data: Type.Optional(Type.Record(Type.String(), Type.Unknown())) },
    { additionalProperties: false }
  ),
  adapterId: 'core.echo',
  staticEffectScope: 'read_only',
  concurrencyAnalyzerId: 'core.read-only',
  defaultAssignment: 'all_new_agents',
  timeoutMs: 5000,
  outputLimitBytes: 1048576
}

const fileReadDefinition: CapabilityDefinition = {
  id: 'workspace_file_read',
  version: '1.0.0',
  name: 'Workspace File Read',
  kind: 'tool',
  shortDescription: 'Read a UTF-8 file under the configured workspace.',
  searchHints: ['file', 'read', 'workspace'],
  loadMode: 'deferred',
  modelSurfaces: ['callable_schema'],
  inputSchema: Type.Object({ path: Type.String({ minLength: 1 }) }, { additionalProperties: false }),
  adapterId: 'core.workspace-file-read',
  staticEffectScope: 'read_only',
  concurrencyAnalyzerId: 'core.file',
  defaultAssignment: 'all_new_agents',
  timeoutMs: 30000,
  outputLimitBytes: 1048576
}

const fileWriteDefinition: CapabilityDefinition = {
  id: 'workspace_file_write',
  version: '1.0.0',
  name: 'Workspace File Write',
  kind: 'tool',
  shortDescription: 'Write a UTF-8 file under the configured workspace.',
  searchHints: ['file', 'write', 'workspace'],
  loadMode: 'deferred',
  modelSurfaces: ['callable_schema'],
  inputSchema: Type.Object(
    { path: Type.String({ minLength: 1 }), content: Type.String() },
    { additionalProperties: false }
  ),
  adapterId: 'core.workspace-file-write',
  staticEffectScope: 'workspace_write',
  concurrencyAnalyzerId: 'core.file',
  defaultAssignment: 'all_new_agents',
  timeoutMs: 30000,
  outputLimitBytes: 1048576
}

const commandRunDefinition: CapabilityDefinition = {
  id: 'command_run',
  version: '1.0.0',
  name: 'Command Run',
  kind: 'command',
  shortDescription: 'Run a process with explicit arguments and environment.',
  searchHints: ['process', 'shell', 'command'],
  loadMode: 'deferred',
  modelSurfaces: ['callable_schema'],
  inputSchema: Type.Object(
    {
      command: Type.String({ minLength: 1 }),
      args: Type.Optional(Type.Array(Type.String())),
      cwd: Type.Optional(Type.String({ minLength: 1 })),
      env: Type.Optional(Type.Record(Type.String(), Type.String()))
    },
    { additionalProperties: false }
  ),
  adapterId: 'core.command-run',
  staticEffectScope: 'full',
  concurrencyAnalyzerId: 'core.process',
  defaultAssignment: 'none',
  timeoutMs: 120000,
  outputLimitBytes: 1048576
}

const subagentCreateDefinition: CapabilityDefinition = {
  id: 'subagent_create', version: '1.0.0', name: 'Subagent Create', kind: 'tool',
  shortDescription: 'Create a child Agent using the same Agent execution model.',
  searchHints: ['agent', 'child', 'delegate', 'fork'], loadMode: 'eager',
  modelSurfaces: ['callable_schema'],
  inputSchema: Type.Object({
    name: Type.String({ minLength: 1 }),
    forkContext: Type.Union([Type.Literal('full'), Type.Literal('compact'), Type.Literal('none')]),
    model: Type.Optional(Type.String({ minLength: 3 })),
    modelReasoningEffort: Type.Optional(Type.String({ minLength: 1 })),
    initialPrompt: Type.Optional(Type.String({ minLength: 1 })),
    initialMessage: Type.Optional(Type.String({ minLength: 1 }))
  }, { additionalProperties: false }),
  adapterId: 'core.subagent-create', staticEffectScope: 'workspace_write',
  concurrencyAnalyzerId: 'core.agent-capabilities', defaultAssignment: 'all_new_agents',
  timeoutMs: 30000, outputLimitBytes: 262144
}

const subagentMessageDefinition: CapabilityDefinition = {
  id: 'subagent_message', version: '1.0.0', name: 'Subagent Message', kind: 'tool',
  shortDescription: 'Send a copied message to a Subagent in the same Task.',
  searchHints: ['agent', 'message', 'child'], loadMode: 'eager',
  modelSurfaces: ['callable_schema'],
  inputSchema: Type.Object({
    targetAgentId: Type.String({ minLength: 1 }), message: Type.String({ minLength: 1 })
  }, { additionalProperties: false }),
  adapterId: 'core.subagent-message', staticEffectScope: 'workspace_write',
  concurrencyAnalyzerId: 'core.agent-capabilities', defaultAssignment: 'all_new_agents',
  timeoutMs: 30000, outputLimitBytes: 262144
}

const subagentBroadcastDefinition: CapabilityDefinition = {
  id: 'subagent_broadcast', version: '1.0.0', name: 'Subagent Broadcast', kind: 'tool',
  shortDescription: 'Broadcast a copied message across one Agent family.',
  searchHints: ['agent', 'message', 'broadcast'], loadMode: 'eager',
  modelSurfaces: ['callable_schema'],
  inputSchema: Type.Object({ message: Type.String({ minLength: 1 }) }, { additionalProperties: false }),
  adapterId: 'core.subagent-broadcast', staticEffectScope: 'workspace_write',
  concurrencyAnalyzerId: 'core.agent-capabilities', defaultAssignment: 'all_new_agents',
  timeoutMs: 30000, outputLimitBytes: 262144
}

class CapabilitySearchAdapter implements CapabilityAdapter {
  constructor(
    private readonly registry: CapabilityRegistry,
    private readonly store: LensStore,
    private readonly settings: (() => { readonly searchResultMaxTokens: number }) | undefined
  ) {}

  async execute(input: AdapterInput): Promise<AdapterOutput> {
    const query = String(input.arguments.query)
    const kinds = Array.isArray(input.arguments.kinds) ? input.arguments.kinds as string[] : undefined
    const limit = typeof input.arguments.limit === 'number' ? input.arguments.limit : 20
    const catalog = input.agentId === null
      ? this.registry.catalog()
      : this.store.assignedCapabilityCatalog(input.agentId)
    const matches = this.registry.catalog(undefined, query)
      .filter((entry) => catalog.some((assigned) => assigned.capability_id === entry.capability_id))
      .filter((entry) => kinds === undefined || kinds.includes(entry.kind))
      .slice(0, limit)
    const budgeted = budgetCapabilityEntries(
      matches,
      this.settings?.().searchResultMaxTokens ?? 4000
    )
    const requested = Array.isArray(input.arguments.load) ? input.arguments.load.map(String) : []
    const loaded = input.agentId === null
      ? []
      : await this.store.loadCapabilitiesFromSearch(
          input.agentId,
          requested,
          budgeted.entries.map((entry) => entry.capability_id)
        )
    const omittedCount = Object.values(budgeted.omittedByKind).reduce((sum, count) => sum + count, 0)
    return {
      structured: {
        matches: budgeted.entries,
        loaded,
        effective_from: 'next_eligible_model_attempt',
        omitted_by_kind: budgeted.omittedByKind,
        continuation: omittedCount === 0 ? null : { capability_id: 'capability_search' },
        budget: {
          configured_tokens: budgeted.configuredTokenBudget,
          max_utf8_bytes: budgeted.maxUtf8Bytes,
          budget_verified: budgeted.budgetVerified
        }
      }
    }
  }
}

class EchoAdapter implements CapabilityAdapter {
  execute(input: AdapterInput): Promise<AdapterOutput> {
    return Promise.resolve({
      text: String(input.arguments.text),
      ...(typeof input.arguments.data === 'object' && input.arguments.data !== null
        ? { structured: input.arguments.data as Readonly<Record<string, unknown>> }
        : {})
    })
  }
}

class FileReadAdapter implements CapabilityAdapter {
  constructor(private readonly root: string) {}

  async execute(input: AdapterInput): Promise<AdapterOutput> {
    const path = await withinWorkspace(this.root, String(input.arguments.path), false)
    return { text: await readFile(path, 'utf8') }
  }
}

class FileWriteAdapter implements CapabilityAdapter {
  constructor(private readonly root: string) {}

  async execute(input: AdapterInput): Promise<AdapterOutput> {
    const path = await withinWorkspace(this.root, String(input.arguments.path), true)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, String(input.arguments.content), 'utf8')
    return { structured: { path: relative(this.root, path), bytes: Buffer.byteLength(String(input.arguments.content)) } }
  }
}

class CommandRunAdapter implements CapabilityAdapter {
  constructor(
    private readonly root: string,
    private readonly settings: (() => { readonly timeoutMs: number; readonly outputLimitBytes: number }) | undefined,
    private readonly logs: StructuredLogRecorder | undefined
  ) {}

  async execute(input: AdapterInput, signal: AbortSignal): Promise<AdapterOutput> {
    const cwdValue = typeof input.arguments.cwd === 'string' ? input.arguments.cwd : '.'
    const cwd = await withinWorkspace(this.root, cwdValue, false)
    const settings = this.settings?.() ?? {
      timeoutMs: input.capability.timeoutMs,
      outputLimitBytes: input.capability.outputLimitBytes
    }
    const output = await runWorker({
      callId: input.callId,
      command: String(input.arguments.command),
      args: Array.isArray(input.arguments.args) ? input.arguments.args.map(String) : [],
      cwd,
      env: typeof input.arguments.env === 'object' && input.arguments.env !== null
        ? input.arguments.env as Readonly<Record<string, string>>
        : {},
      timeoutMs: settings.timeoutMs,
      stdoutLimitBytes: settings.outputLimitBytes,
      stderrLimitBytes: settings.outputLimitBytes,
      outputLimitBytes: settings.outputLimitBytes
    }, signal, this.logs)
    return {
      outcome: output.exitCode === 0 && output.signal === null ? 'success' : 'failed',
      ...(output.exitCode === 0 && output.signal === null ? {} : { errorCode: 'WORKER_EXIT_NONZERO' as const }),
      text: output.stdout,
      structured: {
        exit_code: output.exitCode,
        signal: output.signal,
        stderr: output.stderr,
        duration_ms: output.durationMs,
        artifacts: output.artifacts,
        stdout_truncated: output.stdoutTruncated,
        stderr_truncated: output.stderrTruncated
      }
    }
  }
}

class SubagentCreateAdapter implements CapabilityAdapter {
  constructor(
    private readonly store: LensStore,
    private readonly createSubagent?: (
      input: CoreSubagentCreateInput
    ) => Promise<Readonly<Record<string, unknown>>>
  ) {}

  async execute(input: AdapterInput): Promise<AdapterOutput> {
    if (input.agentId === null) throw lensError('SUBAGENT_TARGET_INVALID', 'A Direct Call cannot create a Subagent.', 422)
    const create = this.createSubagent ?? ((request: CoreSubagentCreateInput) => this.store.createSubagent(request))
    const created = await create({
      parentAgentId: input.agentId,
      name: String(input.arguments.name),
      forkContext: input.arguments.forkContext as 'full' | 'compact' | 'none',
      ...(typeof input.arguments.model === 'string' ? { model: input.arguments.model } : {}),
      ...(typeof input.arguments.modelReasoningEffort === 'string'
        ? { modelReasoningEffort: input.arguments.modelReasoningEffort }
        : {}),
      ...(typeof input.arguments.initialPrompt === 'string' ? { initialPrompt: input.arguments.initialPrompt } : {}),
      ...(typeof input.arguments.initialMessage === 'string' ? { initialMessage: input.arguments.initialMessage } : {})
    })
    return { structured: created }
  }
}

class SubagentMessageAdapter implements CapabilityAdapter {
  constructor(private readonly store: LensStore) {}

  async execute(input: AdapterInput): Promise<AdapterOutput> {
    if (input.agentId === null) throw lensError('SUBAGENT_TARGET_INVALID', 'A Direct Call cannot send an Agent message.', 422)
    const created = await this.store.sendSubagentMessage(
      input.agentId,
      String(input.arguments.targetAgentId),
      String(input.arguments.message)
    )
    return { structured: created }
  }
}

class SubagentBroadcastAdapter implements CapabilityAdapter {
  constructor(private readonly store: LensStore) {}

  async execute(input: AdapterInput): Promise<AdapterOutput> {
    if (input.agentId === null) throw lensError('SUBAGENT_TARGET_INVALID', 'A Direct Call cannot broadcast an Agent message.', 422)
    const created = await this.store.broadcastSubagentMessage(input.agentId, String(input.arguments.message))
    return { structured: { deliveries: created } }
  }
}

async function withinWorkspace(root: string, path: string, allowMissing: boolean): Promise<string> {
  const absoluteRoot = await realpath(resolve(root))
  const target = resolve(absoluteRoot, path)
  if (!isWithin(absoluteRoot, target)) {
    throw lensError('CALL_ARGUMENTS_INVALID', 'The path is outside the workspace.', 422)
  }
  let existing = target
  for (;;) {
    try {
      await lstat(existing)
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || !allowMissing) throw error
      const parent = resolve(existing, '..')
      if (parent === existing) throw error
      existing = parent
    }
  }
  const resolvedExisting = await realpath(existing)
  if (!isWithin(absoluteRoot, resolvedExisting)) {
    throw lensError('CALL_ARGUMENTS_INVALID', 'The path resolves outside the workspace.', 422)
  }
  return target
}

function isWithin(root: string, target: string): boolean {
  const relation = relative(root, target)
  return relation === '' || (relation !== '..' && !relation.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`))
}
