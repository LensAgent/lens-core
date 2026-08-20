import { lstat, mkdir, open, readFile, readdir, realpath, writeFile } from 'node:fs/promises'
import { dirname, relative, resolve, sep } from 'node:path'
import { Type } from '@sinclair/typebox'
import type {
  AdapterInput,
  AdapterOutput,
  ArtifactCandidate,
  CapabilityAdapter,
  CapabilityDefinition
} from '../../../../../packages/contracts/src/index.js'
import { lensError, type PolicyValue } from '../../../../../packages/contracts/src/index.js'
import type { FrontendIngress, LensStore } from '../store/store.js'
import { restrictedProcessEnvironment } from '../execution/process-environment.js'
import { runWorker } from '../execution/worker.js'
import { createCapabilityAdapterManifest } from '../adapters/manifests.js'
import { HarnessConfigSchema } from '../config/schema.js'
import { tryWriteLog, type StructuredLogRecorder } from '../observability/structured-log.js'
import type { LspServerConfig } from '../config/schema.js'
import { budgetCapabilityEntries, searchCatalog, type CapabilityRegistry } from './registry.js'
import {
  discoverWorkspaceSkills,
  loadWorkspaceSkill,
  type LoadedWorkspaceSkill,
  type WorkspaceSkill
} from './skill-loader.js'
import { LspClientPool, lspWorkspacePath } from './lsp-client.js'
import { Mutex } from '../../shared/mutex.js'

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

export interface CoreUserQuestion {
  readonly version: 'user-question-v1'
  readonly kind: 'ask_user' | 'policy_approval'
  readonly question: string
  readonly options?: readonly {
    readonly label: string
    readonly value: string
    readonly description?: string
  }[]
  readonly allowFreeform: boolean
  readonly multiSelect: boolean
}

export function userQuestionFromArguments(
  argumentsValue: Readonly<Record<string, unknown>>
): CoreUserQuestion {
  const rawOptions = Array.isArray(argumentsValue.options) ? argumentsValue.options : []
  const options = rawOptions.flatMap((option) => {
    if (typeof option !== 'object' || option === null || Array.isArray(option)) return []
    const record = option as Readonly<Record<string, unknown>>
    if (typeof record.label !== 'string' || typeof record.value !== 'string') return []
    return [{
      label: record.label,
      value: record.value,
      ...(typeof record.description === 'string' ? { description: record.description } : {})
    }]
  })
  return {
    version: 'user-question-v1',
    kind: 'ask_user',
    question: String(argumentsValue.question),
    ...(options.length === 0 ? {} : { options }),
    allowFreeform: argumentsValue.allow_freeform === true || options.length === 0,
    multiSelect: argumentsValue.multi_select === true
  }
}

export function registerCoreCapabilities(
  registry: CapabilityRegistry,
  dependencies: {
    readonly store: LensStore
    readonly workspaceRoot: string
    readonly workerSettings?: () => { readonly timeoutMs: number; readonly outputLimitBytes: number }
    readonly capabilityInputSettings?: () => { readonly searchResultMaxTokens: number }
    readonly lspSettings?: () => Readonly<Record<string, Readonly<LspServerConfig>>>
    readonly createSubagent?: (input: CoreSubagentCreateInput) => Promise<Readonly<Record<string, unknown>>>
    readonly policyForCapability?: (agentId: string, capabilityId: string) => PolicyValue | undefined
    readonly compactContext?: (agentId: string) => Promise<Readonly<Record<string, unknown>>>
    readonly logs?: StructuredLogRecorder
    readonly lspPool?: LspClientPool
  }
): void {
  const skillDiscovery = discoverWorkspaceSkills(dependencies.workspaceRoot)
  const skillsById = new Map(skillDiscovery.skills.map((skill) => [skill.id, skill]))
  for (const conflict of skillDiscovery.conflicts) {
    tryWriteLog(dependencies.logs, {
      level: 'warn',
      class: 'diagnostic',
      event: 'capability.skill_conflict',
      component: 'capability-registry',
      capabilityId: conflict.id,
      sourceDigest: conflict.selectedDiscoveryDigest
    })
  }
  registry.register(
    capabilitySearchDefinition,
    new CapabilitySearchAdapter(
      registry,
      dependencies.store,
      dependencies.capabilityInputSettings,
      dependencies.policyForCapability,
      skillsById,
      dependencies.logs
    ),
    createCapabilityAdapterManifest(capabilitySearchDefinition, HarnessConfigSchema.properties.capabilityInput)
  )
  registry.register(
    programmaticToolRunDefinition,
    new ProgrammaticToolRunAdapter(),
    createCapabilityAdapterManifest(programmaticToolRunDefinition)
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
    terminalCommandRunDefinition,
    new TerminalCommandRunAdapter(dependencies.workspaceRoot, dependencies.workerSettings, dependencies.logs),
    createCapabilityAdapterManifest(terminalCommandRunDefinition, HarnessConfigSchema.properties.worker)
  )
  registry.register(editFileDefinition, new EditFileAdapter(dependencies.workspaceRoot), createCapabilityAdapterManifest(editFileDefinition))
  registry.register(globDefinition, new GlobAdapter(dependencies.workspaceRoot), createCapabilityAdapterManifest(globDefinition))
  registry.register(grepDefinition, new GrepAdapter(dependencies.workspaceRoot), createCapabilityAdapterManifest(grepDefinition))
  registry.register(updatePlanDefinition, new UpdatePlanAdapter(dependencies.store), createCapabilityAdapterManifest(updatePlanDefinition))
  registry.register(updateTodoDefinition, new UpdatePlanAdapter(dependencies.store), createCapabilityAdapterManifest(updateTodoDefinition))
  registry.register(askUserDefinition, new AskUserAdapter(), createCapabilityAdapterManifest(askUserDefinition))
  registry.register(
    slashCommandListDefinition,
    new SlashCommandListAdapter(registry, dependencies.policyForCapability),
    createCapabilityAdapterManifest(slashCommandListDefinition)
  )
  registry.register(
    slashCommandRunDefinition,
    new SlashCommandRunAdapter(registry),
    createCapabilityAdapterManifest(slashCommandRunDefinition)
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
  registry.register(
    subagentWaitDefinition,
    new SubagentWaitAdapter(dependencies.store),
    createCapabilityAdapterManifest(subagentWaitDefinition)
  )
  registry.register(
    compactCommandDefinition,
    new CompactCommandAdapter(dependencies.compactContext),
    createCapabilityAdapterManifest(compactCommandDefinition)
  )
  for (const skill of skillDiscovery.skills) {
    registry.register(
      skillDefinition(skill),
      new SkillInstructionAdapter(skill),
      createCapabilityAdapterManifest(skillDefinition(skill))
    )
  }
  registry.register(
    lspRequestDefinition,
    new LspRequestAdapter(dependencies.workspaceRoot, dependencies.lspSettings, dependencies.lspPool),
    createCapabilityAdapterManifest(lspRequestDefinition, HarnessConfigSchema.properties.lspServers)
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

const programmaticToolRunDefinition: CapabilityDefinition = {
  id: 'programmatic_tool_run',
  version: '1.0.1',
  name: 'Programmatic Tool Run',
  kind: 'tool',
  shortDescription: 'Run bounded tool-heavy work through the Provider-hosted program runtime.',
  searchHints: ['program', 'ptc', 'tool', 'batch'],
  loadMode: 'eager',
  modelSurfaces: ['callable_schema'],
  inputSchema: Type.Object({
    program: Type.String({ minLength: 1 }),
    capabilityIds: Type.Array(Type.String({ minLength: 1 }), { uniqueItems: true })
  }, { additionalProperties: false }),
  outputSchema: Type.Object({
    result: Type.String(),
    status: Type.Union([Type.Literal('completed'), Type.Literal('incomplete')])
  }, { additionalProperties: false }),
  adapterId: 'core.programmatic-tool-run',
  staticEffectScope: 'read_only',
  concurrencyAnalyzerId: 'core.read-only',
  defaultAssignment: 'all_new_agents',
  timeoutMs: 120000,
  outputLimitBytes: 1048576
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
  id: 'read_file',
  version: '1.0.0',
  name: 'Read File',
  kind: 'tool',
  shortDescription: 'Read a UTF-8 file under the configured workspace.',
  searchHints: ['file', 'read', 'workspace'],
  loadMode: 'deferred',
  modelSurfaces: ['callable_schema'],
  inputSchema: Type.Object({ path: Type.String({ minLength: 1 }) }, { additionalProperties: false }),
  adapterId: 'core.read-file',
  staticEffectScope: 'read_only',
  concurrencyAnalyzerId: 'core.file',
  defaultAssignment: 'all_new_agents',
  timeoutMs: 30000,
  outputLimitBytes: 1048576
}

const fileWriteDefinition: CapabilityDefinition = {
  id: 'write_file',
  version: '1.0.0',
  name: 'Write File',
  kind: 'tool',
  shortDescription: 'Write a UTF-8 file under the configured workspace.',
  searchHints: ['file', 'write', 'workspace'],
  loadMode: 'deferred',
  modelSurfaces: ['callable_schema'],
  inputSchema: Type.Object(
    { path: Type.String({ minLength: 1 }), content: Type.String() },
    { additionalProperties: false }
  ),
  adapterId: 'core.write-file',
  staticEffectScope: 'workspace_write',
  concurrencyAnalyzerId: 'core.file',
  defaultAssignment: 'all_new_agents',
  timeoutMs: 30000,
  outputLimitBytes: 1048576
}

const terminalCommandRunDefinition: CapabilityDefinition = {
  id: 'terminal_command_run',
  version: '1.0.0',
  name: 'Terminal Command Run',
  kind: 'tool',
  shortDescription: 'Run a process with explicit arguments and environment.',
  searchHints: ['process', 'shell', 'command'],
  loadMode: 'deferred',
  modelSurfaces: ['callable_schema'],
  inputSchema: Type.Object(
    {
      command: Type.String({ minLength: 1 }),
      args: Type.Optional(Type.Array(Type.String())),
      cwd: Type.Optional(Type.String({ minLength: 1 })),
      env: Type.Optional(Type.Record(Type.String(), Type.String())),
      artifact_paths: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { maxItems: 128 }))
    },
    { additionalProperties: false }
  ),
  adapterId: 'core.terminal-command-run',
  staticEffectScope: 'full',
  concurrencyAnalyzerId: 'core.process',
  defaultAssignment: 'configured',
  timeoutMs: 120000,
  outputLimitBytes: 1048576
}

const editFileDefinition: CapabilityDefinition = {
  id: 'edit_file',
  version: '1.0.0',
  name: 'Edit File',
  kind: 'tool',
  shortDescription: 'Replace an exact string in a UTF-8 workspace file.',
  searchHints: ['file', 'edit', 'replace', 'patch'],
  loadMode: 'deferred',
  modelSurfaces: ['callable_schema'],
  inputSchema: Type.Object({
    path: Type.String({ minLength: 1 }),
    old_string: Type.String({ minLength: 1 }),
    new_string: Type.String(),
    replace_all: Type.Optional(Type.Boolean())
  }, { additionalProperties: false }),
  adapterId: 'core.edit-file',
  staticEffectScope: 'workspace_write',
  concurrencyAnalyzerId: 'core.file',
  defaultAssignment: 'all_new_agents',
  timeoutMs: 30000,
  outputLimitBytes: 262144
}

const globDefinition: CapabilityDefinition = {
  id: 'glob',
  version: '1.0.0',
  name: 'Glob',
  kind: 'tool',
  shortDescription: 'Find workspace files matching a glob pattern.',
  searchHints: ['file', 'find', 'glob', 'list'],
  loadMode: 'deferred',
  modelSurfaces: ['callable_schema'],
  inputSchema: Type.Object({
    pattern: Type.String({ minLength: 1 }),
    path: Type.Optional(Type.String({ minLength: 1 })),
    include_hidden: Type.Optional(Type.Boolean()),
    max_results: Type.Optional(Type.Integer({ minimum: 1, maximum: 10000 }))
  }, { additionalProperties: false }),
  adapterId: 'core.glob',
  staticEffectScope: 'read_only',
  concurrencyAnalyzerId: 'core.file-search',
  defaultAssignment: 'all_new_agents',
  timeoutMs: 30000,
  outputLimitBytes: 1048576
}

const grepDefinition: CapabilityDefinition = {
  id: 'grep',
  version: '1.0.0',
  name: 'Grep',
  kind: 'tool',
  shortDescription: 'Search UTF-8 workspace files for a text or regular expression.',
  searchHints: ['file', 'search', 'grep', 'text'],
  loadMode: 'deferred',
  modelSurfaces: ['callable_schema'],
  inputSchema: Type.Object({
    pattern: Type.String({ minLength: 1 }),
    path: Type.Optional(Type.String({ minLength: 1 })),
    glob: Type.Optional(Type.String({ minLength: 1 })),
    literal: Type.Optional(Type.Boolean()),
    case_sensitive: Type.Optional(Type.Boolean()),
    include_hidden: Type.Optional(Type.Boolean()),
    max_results: Type.Optional(Type.Integer({ minimum: 1, maximum: 10000 })),
    max_bytes_per_file: Type.Optional(Type.Integer({ minimum: 1, maximum: 10485760 }))
  }, { additionalProperties: false }),
  adapterId: 'core.grep',
  staticEffectScope: 'read_only',
  concurrencyAnalyzerId: 'core.file-search',
  defaultAssignment: 'all_new_agents',
  timeoutMs: 30000,
  outputLimitBytes: 2097152
}

const planInputSchema = Type.Object({
  explanation: Type.Optional(Type.String()),
  plan: Type.Array(Type.Object({
    step: Type.String({ minLength: 1 }),
    status: Type.Union([
      Type.Literal('pending'), Type.Literal('in_progress'), Type.Literal('completed')
    ])
  }, { additionalProperties: false }), { maxItems: 100 })
}, { additionalProperties: false })

const updatePlanDefinition: CapabilityDefinition = {
  id: 'update_plan',
  version: '1.0.0',
  name: 'Update Plan',
  kind: 'tool',
  shortDescription: 'Replace the current Agent execution plan.',
  searchHints: ['plan', 'progress', 'todo', 'steps'],
  loadMode: 'eager',
  modelSurfaces: ['callable_schema'],
  inputSchema: planInputSchema,
  adapterId: 'core.update-plan',
  staticEffectScope: 'workspace_write',
  concurrencyAnalyzerId: 'core.agent-capabilities',
  defaultAssignment: 'all_new_agents',
  timeoutMs: 5000,
  outputLimitBytes: 262144
}

const updateTodoDefinition: CapabilityDefinition = {
  ...updatePlanDefinition,
  id: 'update_todo',
  name: 'Update Todo',
  adapterId: 'core.update-todo'
}

const askUserDefinition: CapabilityDefinition = {
  id: 'ask_user',
  version: '1.0.0',
  name: 'Ask User',
  kind: 'tool',
  shortDescription: 'Pause the current Agent and request a structured user answer.',
  searchHints: ['user', 'question', 'input', 'choice', 'approval'],
  loadMode: 'eager',
  modelSurfaces: ['callable_schema'],
  inputSchema: Type.Object({
    question: Type.String({ minLength: 1 }),
    options: Type.Optional(Type.Array(Type.Object({
      label: Type.String({ minLength: 1 }),
      value: Type.String({ minLength: 1 }),
      description: Type.Optional(Type.String())
    }, { additionalProperties: false }), { maxItems: 100 })),
    allow_freeform: Type.Optional(Type.Boolean()),
    multi_select: Type.Optional(Type.Boolean())
  }, { additionalProperties: false }),
  adapterId: 'core.ask-user',
  staticEffectScope: 'read_only',
  concurrencyAnalyzerId: 'core.read-only',
  defaultAssignment: 'all_new_agents',
  timeoutMs: 86400000,
  outputLimitBytes: 262144
}

const slashCommandListDefinition: CapabilityDefinition = {
  id: 'slash_command_list',
  version: '1.0.0',
  name: 'Slash Command List',
  kind: 'tool',
  shortDescription: 'List registered slash commands and their input schemas.',
  searchHints: ['slash', 'command', 'list', 'discover'],
  loadMode: 'eager',
  modelSurfaces: ['callable_schema'],
  inputSchema: Type.Object({}, { additionalProperties: false }),
  adapterId: 'core.slash-command-list',
  staticEffectScope: 'read_only',
  concurrencyAnalyzerId: 'core.read-only',
  defaultAssignment: 'all_new_agents',
  timeoutMs: 5000,
  outputLimitBytes: 524288
}

const slashCommandRunDefinition: CapabilityDefinition = {
  id: 'slash_command_run',
  version: '1.0.0',
  name: 'Slash Command Run',
  kind: 'tool',
  shortDescription: 'Invoke a registered slash command such as /compact.',
  searchHints: ['slash', 'command', 'run', 'invoke'],
  loadMode: 'eager',
  modelSurfaces: ['callable_schema'],
  inputSchema: Type.Object({
    command: Type.String({ minLength: 1 }),
    arguments: Type.Optional(Type.Record(Type.String({ minLength: 1 }), Type.Unknown()))
  }, { additionalProperties: false }),
  adapterId: 'core.slash-command-run',
  staticEffectScope: 'full',
  concurrencyAnalyzerId: 'core.agent-capabilities',
  defaultAssignment: 'all_new_agents',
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

const subagentWaitDefinition: CapabilityDefinition = {
  id: 'subagent_wait', version: '1.0.0', name: 'Subagent Wait', kind: 'tool',
  shortDescription: 'Wait for a Subagent to finish its active Run or send a message.',
  searchHints: ['agent', 'wait', 'child', 'message'], loadMode: 'eager',
  modelSurfaces: ['callable_schema'],
  inputSchema: Type.Object({
    targetAgentId: Type.String({ minLength: 1 }),
    timeoutMs: Type.Optional(Type.Integer({ minimum: 1, maximum: 120000 }))
  }, { additionalProperties: false }),
  adapterId: 'core.subagent-wait', staticEffectScope: 'read_only',
  concurrencyAnalyzerId: 'core.subagent-wait', defaultAssignment: 'all_new_agents',
  timeoutMs: 125000, outputLimitBytes: 262144
}

const compactCommandDefinition: CapabilityDefinition = {
  id: 'compact', version: '1.0.0', name: '/compact', kind: 'command',
  shortDescription: 'Compact the current Agent Context.',
  searchHints: ['slash', 'compact', 'context'], loadMode: 'eager',
  modelSurfaces: ['prompt_instruction'],
  promptText: 'Invoke /compact when the current Context should be compacted before continuing.',
  adapterId: 'core.slash-command-compact', staticEffectScope: 'full',
  concurrencyAnalyzerId: 'core.agent-capabilities', defaultAssignment: 'all_new_agents',
  timeoutMs: 120000, outputLimitBytes: 1048576
}

class CapabilitySearchAdapter implements CapabilityAdapter {
  readonly #loadedSkillDigests = new Map<string, string>()
  readonly #skillLoadMutex = new Mutex()

  constructor(
    private readonly registry: CapabilityRegistry,
    private readonly store: LensStore,
    private readonly settings: (() => { readonly searchResultMaxTokens: number }) | undefined,
    private readonly policyForCapability?: (agentId: string, capabilityId: string) => PolicyValue | undefined,
    private readonly skills: ReadonlyMap<string, WorkspaceSkill> = new Map(),
    private readonly logs?: StructuredLogRecorder
  ) {}

  async execute(input: AdapterInput): Promise<AdapterOutput> {
    const query = String(input.arguments.query)
    const kinds = Array.isArray(input.arguments.kinds) ? input.arguments.kinds as string[] : undefined
    const limit = typeof input.arguments.limit === 'number' ? input.arguments.limit : 20
    const agentId = input.agentId
    const policyForCapability = this.policyForCapability
    const slashCommandsEnabled = agentId === null || policyForCapability === undefined
      || policyForCapability(agentId, 'slash_command_run') !== undefined
    const catalog = agentId === null
      ? this.registry.catalog()
      : this.store.assignedCapabilityCatalog(agentId).filter((entry) => entry.capability_id === 'capability_search'
        || (entry.kind === 'command' && slashCommandsEnabled)
        || policyForCapability === undefined
        || policyForCapability(agentId, entry.capability_id) !== undefined)
    const matches = searchCatalog(catalog, query)
      .map((result) => result.entry)
      .filter((entry) => kinds === undefined || kinds.includes(entry.kind))
      .slice(0, limit)
    const budgeted = budgetCapabilityEntries(
      matches,
      this.settings?.().searchResultMaxTokens ?? 4000
    )
    const requested = Array.isArray(input.arguments.load) ? input.arguments.load.map(String) : []
    const allowedCapabilityIds = budgeted.entries.map((entry) => entry.capability_id)
    if (requested.some((capabilityId) => !allowedCapabilityIds.includes(capabilityId))) {
      throw lensError('CALL_ARGUMENTS_INVALID', 'A requested Capability was not returned by this search.', 422)
    }
    const loadAgentId = input.agentId
    const loaded = loadAgentId === null
      ? []
      : await this.#skillLoadMutex.runExclusive(async () => {
          const preparedSkills = requested.flatMap((capabilityId) => {
            const skill = this.skills.get(capabilityId)
            if (skill === undefined) return []
            const loadedSkill = loadWorkspaceSkill(skill)
            const definition = skillDefinition(loadedSkill)
            const adapter = new SkillInstructionAdapter(skill)
            const manifest = createCapabilityAdapterManifest(definition)
            const snapshot = this.registry.previewDefinitionReplacement(definition, adapter, manifest)
            return [{ capabilityId, loadedSkill, definition, adapter, manifest, snapshot }]
          })
          const result = await this.store.loadCapabilitiesFromSearch(
            loadAgentId,
            requested,
            allowedCapabilityIds,
            preparedSkills.map((item) => item.snapshot)
          )
          for (const prepared of preparedSkills) {
            this.registry.replaceDefinition(prepared.definition, prepared.adapter, prepared.manifest)
            const cacheKey = `${loadAgentId}\u0000${prepared.capabilityId}`
            const previousDigest = this.#loadedSkillDigests.get(cacheKey)
            this.#loadedSkillDigests.set(cacheKey, prepared.loadedSkill.digest)
            tryWriteLog(this.logs, {
              level: 'info',
              class: 'operation',
              event: previousDigest === undefined
                ? 'capability.skill_loaded'
                : result.refreshed.includes(prepared.capabilityId)
                    && previousDigest !== prepared.loadedSkill.digest
                  ? 'capability.skill_reloaded'
                  : 'capability.skill_cache_hit',
              component: 'capability-registry',
              agentId: loadAgentId,
              capabilityId: prepared.capabilityId,
              sourceDigest: prepared.loadedSkill.digest,
              inputBytes: Buffer.byteLength(prepared.loadedSkill.promptText, 'utf8')
            })
          }
          return result.loaded
        })
    if (input.agentId !== null) {
      for (const capabilityId of loaded) {
        tryWriteLog(this.logs, {
          level: 'info',
          class: 'operation',
          event: 'capability.loaded',
          component: 'capability-registry',
          agentId: input.agentId,
          capabilityId
        })
      }
    }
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

class ProgrammaticToolRunAdapter implements CapabilityAdapter {
  execute(): Promise<AdapterOutput> {
    return Promise.reject(lensError(
      'CAPABILITY_UNAVAILABLE',
      'Programmatic Tool Run is Provider-hosted and cannot execute through a local Adapter.',
      422
    ))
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

class TerminalCommandRunAdapter implements CapabilityAdapter {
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
    const explicitEnvironment = typeof input.arguments.env === 'object' && input.arguments.env !== null
      ? input.arguments.env as Readonly<Record<string, string>>
      : {}
    const output = await runWorker({
      callId: input.callId,
      command: String(input.arguments.command),
      args: Array.isArray(input.arguments.args) ? input.arguments.args.map(String) : [],
      cwd,
      env: restrictedProcessEnvironment(explicitEnvironment),
      artifactPaths: Array.isArray(input.arguments.artifact_paths)
        ? await Promise.all(input.arguments.artifact_paths.map((path) => withinWorkspace(this.root, String(path), false)))
        : [],
      timeoutMs: settings.timeoutMs,
      stdoutLimitBytes: settings.outputLimitBytes,
      stderrLimitBytes: settings.outputLimitBytes,
      outputLimitBytes: settings.outputLimitBytes
    }, signal, this.logs)
    const artifactCandidates: ArtifactCandidate[] = []
    let artifactTruncated = false
    let remainingArtifactBytes = settings.outputLimitBytes
    for (const artifact of output.artifacts) {
      const path = await withinWorkspace(this.root, artifact.path, false)
      if (artifact.byteLength > remainingArtifactBytes) {
        artifactTruncated = true
        continue
      }
      const bytes = await readWorkerArtifact(path, artifact.byteLength)
      artifactCandidates.push({
        name: relative(this.root, path),
        mediaType: artifact.mediaType,
        bytes
      })
      remainingArtifactBytes -= bytes.byteLength
    }
    return {
      outcome: output.exitCode === 0 && output.signal === null ? 'success' : 'failed',
      ...(output.exitCode === 0 && output.signal === null ? {} : { errorCode: 'WORKER_EXIT_NONZERO' as const }),
      text: output.stdout,
      structured: {
        exit_code: output.exitCode,
        signal: output.signal,
        stderr: output.stderr,
        duration_ms: output.durationMs,
        artifacts: output.artifacts.map((artifact) => ({
          media_type: artifact.mediaType,
          byte_length: artifact.byteLength
        })),
        stdout_truncated: output.stdoutTruncated,
        stderr_truncated: output.stderrTruncated,
        artifact_truncated: artifactTruncated
      },
      artifacts: artifactCandidates,
      ...(artifactTruncated ? { truncated: true } : {})
    }
  }
}

async function readWorkerArtifact(path: string, expectedByteLength: number): Promise<Buffer> {
  const handle = await open(path, 'r')
  try {
    const before = await handle.stat()
    if (!before.isFile() || before.size !== expectedByteLength) {
      throw lensError('RESULT_NORMALIZATION_FAILED', 'The Worker Artifact changed before it was collected.', 422)
    }
    const bytes = Buffer.alloc(expectedByteLength)
    let offset = 0
    while (offset < expectedByteLength) {
      const read = await handle.read(bytes, offset, expectedByteLength - offset, offset)
      if (read.bytesRead === 0) break
      offset += read.bytesRead
    }
    const after = await handle.stat()
    if (offset !== expectedByteLength || after.size !== expectedByteLength) {
      throw lensError('RESULT_NORMALIZATION_FAILED', 'The Worker Artifact changed before it was collected.', 422)
    }
    return bytes
  } finally {
    await handle.close()
  }
}

class EditFileAdapter implements CapabilityAdapter {
  constructor(private readonly root: string) {}

  async execute(input: AdapterInput): Promise<AdapterOutput> {
    const path = await withinWorkspace(this.root, String(input.arguments.path), false)
    const oldString = String(input.arguments.old_string)
    const newString = String(input.arguments.new_string)
    const content = await readFile(path, 'utf8')
    const occurrences = content.split(oldString).length - 1
    if (occurrences === 0) {
      throw lensError('CALL_ARGUMENTS_INVALID', 'The old_string was not found in the file.', 422)
    }
    if (occurrences > 1 && input.arguments.replace_all !== true) {
      throw lensError('CALL_ARGUMENTS_INVALID', 'The old_string occurs more than once; set replace_all to edit all matches.', 422)
    }
    const updated = input.arguments.replace_all === true
      ? content.split(oldString).join(newString)
      : content.replace(oldString, newString)
    await writeFile(path, updated, 'utf8')
    return {
      structured: {
        path: relative(this.root, path),
        replacements: input.arguments.replace_all === true ? occurrences : 1,
        bytes: Buffer.byteLength(updated)
      }
    }
  }
}

class GlobAdapter implements CapabilityAdapter {
  constructor(private readonly root: string) {}

  async execute(input: AdapterInput, signal: AbortSignal): Promise<AdapterOutput> {
    const pattern = String(input.arguments.pattern)
    const matcher = globMatcher(pattern)
    const files = await workspaceFiles(
      this.root,
      typeof input.arguments.path === 'string' ? input.arguments.path : '.',
      input.arguments.include_hidden === true,
      signal
    )
    const maximum = positiveLimit(input.arguments.max_results, 1000)
    const matches = files
      .map((file) => file.relativePath)
      .filter((path) => matcher.test(path))
      .sort(compareCodePoint)
    const selected = matches.slice(0, maximum)
    return {
      text: selected.join('\n'),
      structured: { matches: selected, count: selected.length, truncated: matches.length > selected.length }
    }
  }
}

class GrepAdapter implements CapabilityAdapter {
  constructor(private readonly root: string) {}

  async execute(input: AdapterInput, signal: AbortSignal): Promise<AdapterOutput> {
    const pattern = createSearchRegExp(String(input.arguments.pattern), input.arguments)
    const fileMatcher = typeof input.arguments.glob === 'string'
      ? globMatcher(input.arguments.glob)
      : null
    const files = await workspaceFiles(
      this.root,
      typeof input.arguments.path === 'string' ? input.arguments.path : '.',
      input.arguments.include_hidden === true,
      signal
    )
    const maximum = positiveLimit(input.arguments.max_results, 1000)
    const maxBytes = positiveLimit(input.arguments.max_bytes_per_file, 1048576)
    const matches: Array<Readonly<Record<string, unknown>>> = []
    let truncated = false
    for (const file of files) {
      if (fileMatcher !== null && !fileMatcher.test(file.relativePath)) continue
      if (signal.aborted) throw new DOMException('The search was cancelled.', 'AbortError')
      const bytes = await readFile(file.absolutePath)
      if (bytes.includes(0)) continue
      const text = bytes.subarray(0, maxBytes).toString('utf8')
      const lines = text.split(/\r?\n/u)
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index] ?? ''
        pattern.lastIndex = 0
        if (!pattern.test(line)) continue
        if (matches.length >= maximum) {
          truncated = true
          break
        }
        matches.push({ path: file.relativePath, line: index + 1, text: line })
      }
      if (truncated) break
    }
    return {
      text: matches.map((match) => `${String(match.path)}:${String(match.line)}:${String(match.text)}`).join('\n'),
      structured: { matches, count: matches.length, truncated }
    }
  }
}

class UpdatePlanAdapter implements CapabilityAdapter {
  constructor(private readonly store: LensStore) {}

  async execute(input: AdapterInput): Promise<AdapterOutput> {
    if (input.agentId === null) throw lensError('CALL_ARGUMENTS_INVALID', 'A Plan requires an Agent context.', 422)
    const plan = Array.isArray(input.arguments.plan)
      ? input.arguments.plan as readonly Readonly<Record<string, unknown>>[]
      : []
    const explanation = typeof input.arguments.explanation === 'string' ? input.arguments.explanation : null
    return { structured: await this.store.updateAgentPlan(input.agentId, plan, explanation) }
  }
}

class AskUserAdapter implements CapabilityAdapter {
  execute(): Promise<AdapterOutput> {
    return Promise.reject(lensError('CALL_STATE_CONFLICT', 'Ask User Calls must be answered by the user.', 409))
  }
}

class SlashCommandListAdapter implements CapabilityAdapter {
  constructor(
    private readonly registry: CapabilityRegistry,
    private readonly policyForCapability?: (agentId: string, capabilityId: string) => PolicyValue | undefined
  ) {}

  execute(input: AdapterInput): Promise<AdapterOutput> {
    const agentId = input.agentId
    const policyForCapability = this.policyForCapability
    const slashCommandsEnabled = agentId === null || policyForCapability === undefined
      || policyForCapability(agentId, 'slash_command_run') !== undefined
    const commands = this.registry.catalog('command').flatMap((entry) => {
      const commandPolicy = agentId === null || policyForCapability === undefined
        ? undefined
        : policyForCapability(agentId, entry.capability_id)
      if (!slashCommandsEnabled && commandPolicy === undefined) return []
      const definition = this.registry.resolve(entry.capability_id).definition
      return [{
        name: `/${entry.capability_id}`,
        capability_id: entry.capability_id,
        description: entry.short_description,
        input_schema: definition.inputSchema ?? null,
        definition_version: entry.definition_version
      }]
    })
    return Promise.resolve({ structured: { commands } })
  }
}

class SlashCommandRunAdapter implements CapabilityAdapter {
  constructor(private readonly registry: CapabilityRegistry) {}

  async execute(input: AdapterInput, signal: AbortSignal): Promise<AdapterOutput> {
    const commandId = normalizeSlashCommand(String(input.arguments.command))
    if (!this.registry.catalog('command').some((entry) => entry.capability_id === commandId)) {
      throw lensError('SLASH_COMMAND_NOT_FOUND', 'The requested slash command is not registered.', 422)
    }
    const registered = this.registry.resolve(commandId)
    if (registered.definition.kind !== 'command') {
      throw lensError('SLASH_COMMAND_NOT_FOUND', 'The requested slash command is not registered.', 422)
    }
    const commandArguments = input.arguments.arguments === undefined
      ? {}
      : input.arguments.arguments as Readonly<Record<string, unknown>>
    const argumentsValue = registered.definition.inputSchema === undefined
      ? commandArguments
      : this.registry.validateArguments(commandId, commandArguments)
    return registered.adapter.execute({
      callId: `${input.callId}:slash:${commandId}`,
      capability: registered.definition,
      arguments: argumentsValue,
      agentId: input.agentId,
      workspaceRoot: input.workspaceRoot
    }, signal)
  }
}

class CompactCommandAdapter implements CapabilityAdapter {
  constructor(private readonly compactContext?: (agentId: string) => Promise<Readonly<Record<string, unknown>>>) {}

  async execute(input: AdapterInput): Promise<AdapterOutput> {
    if (input.agentId === null || this.compactContext === undefined) {
      throw lensError('SLASH_COMMAND_NOT_FOUND', 'The /compact command requires an active Agent Runtime.', 422)
    }
    return { structured: await this.compactContext(input.agentId) }
  }
}

function skillDefinition(skill: WorkspaceSkill | LoadedWorkspaceSkill): CapabilityDefinition {
  return {
    id: skill.id,
    version: skill.version,
    name: skill.name,
    kind: 'skill',
    shortDescription: `Workspace instruction Skill from ${skill.relativePath}.`,
    searchHints: ['skill', 'instruction', skill.name],
    loadMode: 'deferred',
    modelSurfaces: ['prompt_instruction'],
    promptText: 'promptText' in skill
      ? skill.promptText
      : `Skill ${skill.name} is deferred. Load ${skill.id} before using its instructions.`,
    adapterId: `core.skill.${skill.id.slice('skill:'.length)}`,
    staticEffectScope: 'read_only',
    effectAnalyzerId: 'core.skill',
    concurrencyAnalyzerId: 'core.skill',
    defaultAssignment: 'all_new_agents',
    timeoutMs: 5000,
    outputLimitBytes: 262144
  }
}

class SkillInstructionAdapter implements CapabilityAdapter {
  constructor(private readonly skill: WorkspaceSkill) {}

  execute(): Promise<AdapterOutput> {
    const loaded = loadWorkspaceSkill(this.skill)
    return Promise.resolve({
      text: loaded.promptText,
      structured: {
        skill_id: loaded.id,
        source_path: loaded.relativePath,
        content_digest: loaded.digest
      }
    })
  }
}

const lspRequestDefinition: CapabilityDefinition = {
  id: 'lsp_request',
  version: '1.1.0',
  name: 'LSP Request',
  kind: 'lsp',
  shortDescription: 'Send a bounded JSON-RPC request or notification to a local Language Server.',
  searchHints: ['lsp', 'language server', 'diagnostics', 'hover', 'definition', 'references', 'rename', 'completion'],
  loadMode: 'deferred',
  modelSurfaces: ['callable_schema'],
  inputSchema: Type.Object({
    server_id: Type.String({ minLength: 1, maxLength: 64, pattern: '^[a-z0-9][a-z0-9._-]{0,63}$' }),
    session_id: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
    method: Type.String({ minLength: 1, maxLength: 256 }),
    params: Type.Optional(Type.Record(Type.String(), Type.Unknown()))
  }, { additionalProperties: false }),
  adapterId: 'core.lsp.stdio',
  effectAnalyzerId: 'core.lsp',
  concurrencyAnalyzerId: 'core.lsp',
  defaultAssignment: 'configured',
  timeoutMs: 30000,
  outputLimitBytes: 1048576
}

class LspRequestAdapter implements CapabilityAdapter {
  private readonly pool: LspClientPool

  constructor(
    private readonly workspaceRoot: string,
    private readonly settings?: () => Readonly<Record<string, Readonly<LspServerConfig>>>,
    pool?: LspClientPool
  ) {
    this.pool = pool ?? new LspClientPool()
  }

  async execute(input: AdapterInput, signal: AbortSignal): Promise<AdapterOutput> {
    const serverId = String(input.arguments.server_id)
    const server = this.settings?.()[serverId]
    if (server === undefined) {
      throw lensError('LSP_SERVER_UNAVAILABLE', 'The configured LSP server is unavailable.', 422)
    }
    const cwd = lspWorkspacePath(this.workspaceRoot, server.workspace ?? '.')
    const method = String(input.arguments.method)
    const result = await this.pool.execute({
      serverId,
      command: server.command,
      args: server.args ?? [],
      cwd,
      sessionId: typeof input.arguments.session_id === 'string' ? input.arguments.session_id : 'default',
      method,
      params: input.arguments.params ?? {},
      ...(server.initializationOptions === undefined ? {} : { initializationOptions: server.initializationOptions }),
      ...(server.maxFrameBytes === undefined ? {} : { maxFrameBytes: server.maxFrameBytes }),
      ...(server.maxBufferBytes === undefined ? {} : { maxBufferBytes: server.maxBufferBytes })
    }, signal)
    return {
      structured: {
        method: result.method,
        response: result.response,
        notifications: result.notifications,
        restarted: result.restarted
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

class SubagentWaitAdapter implements CapabilityAdapter {
  constructor(private readonly store: LensStore) {}

  async execute(input: AdapterInput, signal: AbortSignal): Promise<AdapterOutput> {
    if (input.agentId === null) throw lensError('SUBAGENT_TARGET_INVALID', 'A Direct Call cannot wait for a Subagent.', 422)
    const timeoutMs = positiveLimit(input.arguments.timeoutMs, 30000)
    return {
      structured: await this.store.waitForSubagent(
        input.agentId,
        String(input.arguments.targetAgentId),
        timeoutMs,
        signal
      )
    }
  }
}

async function workspaceFiles(
  root: string,
  startPath: string,
  includeHidden: boolean,
  signal: AbortSignal
): Promise<readonly { readonly absolutePath: string; readonly relativePath: string }[]> {
  const start = await withinWorkspace(root, startPath, false)
  const startInfo = await lstat(start)
  const result: Array<{ readonly absolutePath: string; readonly relativePath: string }> = []
  const visit = async (absolutePath: string, relativePath: string): Promise<void> => {
    if (signal.aborted) throw new DOMException('The file operation was cancelled.', 'AbortError')
    const info = await lstat(absolutePath)
    if (info.isFile()) {
      result.push({ absolutePath, relativePath })
      return
    }
    if (!info.isDirectory()) return
    const entries = await readdir(absolutePath, { withFileTypes: true })
    for (const entry of entries) {
      if (!includeHidden && entry.name.startsWith('.')) continue
      if (entry.isSymbolicLink()) continue
      const childAbsolute = resolve(absolutePath, entry.name)
      const childRelative = relativePath === '' ? entry.name : `${relativePath}/${entry.name}`
      if (!isWithin(await realpath(resolve(root)), childAbsolute)) continue
      await visit(childAbsolute, childRelative.replaceAll(sep, '/'))
    }
  }
  const relativeStart = relative(root, start).replaceAll(sep, '/')
  if (!includeHidden && relativeStart.split('/').some((part) => part.startsWith('.'))) return []
  if (startInfo.isFile()) {
    return [{ absolutePath: start, relativePath: relativeStart }]
  }
  await visit(start, relativeStart)
  return result.sort((left, right) => compareCodePoint(left.relativePath, right.relativePath))
}

function createSearchRegExp(pattern: string, argumentsValue: Readonly<Record<string, unknown>>): RegExp {
  const source = argumentsValue.literal === true ? escapeRegExp(pattern) : pattern
  try {
    return new RegExp(source, argumentsValue.case_sensitive === false ? 'iu' : 'u')
  } catch (error) {
    throw lensError('CALL_ARGUMENTS_INVALID', 'The grep pattern is not a valid regular expression.', 422, { cause: error })
  }
}

function globMatcher(pattern: string): RegExp {
  const normalized = pattern.replaceAll('\\', '/')
  if (normalized.startsWith('/')) throw lensError('CALL_ARGUMENTS_INVALID', 'The glob pattern must be workspace-relative.', 422)
  const hasSlash = normalized.includes('/')
  let source = '^'
  if (!hasSlash) source += '(?:.*/)?'
  for (let index = 0; index < normalized.length; index += 1) {
    const character = normalized[index]
    if (character === undefined) continue
    if (character === '*' && normalized[index + 1] === '*') {
      index += 1
      if (normalized[index + 1] === '/') {
        index += 1
        source += '(?:.*/)?'
      } else {
        source += '.*'
      }
    } else if (character === '*') {
      source += '[^/]*'
    } else if (character === '?') {
      source += '[^/]'
    } else {
      source += escapeRegExp(character)
    }
  }
  return new RegExp(`${source}$`, 'u')
}

function normalizeSlashCommand(value: string): string {
  const normalized = value.trim().replace(/^\/+/, '')
  if (!/^[A-Za-z0-9._:-]{1,128}$/u.test(normalized)) {
    throw lensError('SLASH_COMMAND_NOT_FOUND', 'The slash command name is invalid.', 422)
  }
  return normalized
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

function positiveLimit(value: unknown, fallback: number): number {
  return Number.isSafeInteger(value) && Number(value) > 0 ? Number(value) : fallback
}

function compareCodePoint(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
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
