import { Type } from '@sinclair/typebox'
import type {
  AdapterInput,
  AdapterOutput,
  CapabilityAdapter,
  CapabilityDefinition
} from '../../../../../packages/contracts/src/index.js'
import { lensError, type PolicyValue } from '../../../../../packages/contracts/src/index.js'
import type { FrontendIngress, LensStore } from '../store/store.js'
import { createCapabilityAdapterManifest } from '../adapters/manifests.js'
import { HarnessConfigSchema } from '../config/schema.js'
import { tryWriteLog, type StructuredLogRecorder } from '../observability/structured-log.js'
import type { LspServerConfig } from '../config/schema.js'
import { budgetCapabilityEntries, searchCatalog, type CapabilityRegistry } from './registry.js'
import {
  discoverWorkspaceSkills,
  loadProjectSkill,
  type LoadedProjectSkill,
  type ProjectSkill
} from './skill-loader.js'
import { LspClientPool, lspProjectPath } from './lsp-client.js'
import { Mutex } from '../../shared/mutex.js'
import type { ExecutorClient } from '../executor/client.js'
import {
  executorEditFileDefinition,
  executorFileReadDefinition,
  executorFileWriteDefinition,
  executorGlobDefinition,
  executorGrepDefinition,
  executorTerminalCommandRunDefinition,
  gitRunDefinition,
  internetSearchDefinition,
  openInFileManagerDefinition,
  ExecutorEditFileAdapter,
  ExecutorFileReadAdapter,
  ExecutorFileWriteAdapter,
  ExecutorGlobAdapter,
  ExecutorGrepAdapter,
  ExecutorOpenInFileManagerAdapter,
  ExecutorTerminalCommandRunAdapter,
  GitRunAdapter,
  InternetSearchAdapter
} from './executor-adapters.js'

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
    readonly workspacePaths: () => readonly string[]
    readonly executor: ExecutorClient
    readonly workerSettings?: () => { readonly timeoutMs: number; readonly outputLimitBytes: number }
    readonly capabilityInputSettings?: () => { readonly searchResultMaxTokens: number }
    readonly lspSettings?: () => Readonly<Record<string, Readonly<LspServerConfig>>>
    readonly createSubagent?: (input: CoreSubagentCreateInput) => Promise<Readonly<Record<string, unknown>>>
    readonly policyForCapability?: (agentId: string, capabilityId: string) => PolicyValue | undefined
    readonly compactContext?: (agentId: string) => Promise<Readonly<Record<string, unknown>>>
    readonly logs?: StructuredLogRecorder
    readonly lspPool?: LspClientPool
  }
): { readonly refreshWorkspaceSkills: (workspacePaths: readonly string[]) => void } {
  let skillsById = new Map<string, ProjectSkill>()
  const logSkillConflicts = (conflicts: readonly { readonly id: string; readonly selectedDiscoveryDigest: string }[]): void => {
    for (const conflict of conflicts) {
      tryWriteLog(dependencies.logs, {
        level: 'warn',
        class: 'diagnostic',
        event: 'capability.skill_conflict',
        component: 'capability-registry',
        capabilityId: conflict.id,
        sourceDigest: conflict.selectedDiscoveryDigest
      })
    }
  }
  const skillSearchAdapter = new CapabilitySearchAdapter(
    registry,
    dependencies.store,
    dependencies.capabilityInputSettings,
    dependencies.policyForCapability,
    skillsById,
    dependencies.logs
  )
  const registerWorkspaceSkills = (workspacePaths: readonly string[]): void => {
    const discovery = discoverWorkspaceSkills(workspacePaths)
    for (const entry of registry.catalog('skill')) registry.unregister(entry.capability_id)
    skillsById = new Map(discovery.skills.map((skill) => [skill.id, skill]))
    skillSearchAdapter.replaceSkills(skillsById)
    logSkillConflicts(discovery.conflicts)
    for (const skill of discovery.skills) {
      const definition = skillDefinition(skill)
      registry.register(
        definition,
        new SkillInstructionAdapter(skill),
        createCapabilityAdapterManifest(definition)
      )
    }
  }
  const skillDiscovery = discoverWorkspaceSkills(dependencies.workspacePaths())
  logSkillConflicts(skillDiscovery.conflicts)
  skillsById = new Map(skillDiscovery.skills.map((skill) => [skill.id, skill]))
  skillSearchAdapter.replaceSkills(skillsById)
  registry.register(
    capabilitySearchDefinition,
    skillSearchAdapter,
    createCapabilityAdapterManifest(capabilitySearchDefinition, HarnessConfigSchema.properties.capabilityInput)
  )
  registry.register(
    programmaticToolRunDefinition,
    new ProgrammaticToolRunAdapter(),
    createCapabilityAdapterManifest(programmaticToolRunDefinition)
  )
  registry.register(echoDefinition, new EchoAdapter(), createCapabilityAdapterManifest(echoDefinition))
  registry.register(
    executorFileReadDefinition,
    new ExecutorFileReadAdapter(dependencies.executor),
    createCapabilityAdapterManifest(executorFileReadDefinition)
  )
  registry.register(
    executorFileWriteDefinition,
    new ExecutorFileWriteAdapter(dependencies.executor),
    createCapabilityAdapterManifest(executorFileWriteDefinition)
  )
  registry.register(
    executorTerminalCommandRunDefinition,
    new ExecutorTerminalCommandRunAdapter(dependencies.executor, dependencies.workerSettings),
    createCapabilityAdapterManifest(executorTerminalCommandRunDefinition, HarnessConfigSchema.properties.worker)
  )
  registry.register(
    executorEditFileDefinition,
    new ExecutorEditFileAdapter(dependencies.executor),
    createCapabilityAdapterManifest(executorEditFileDefinition)
  )
  registry.register(
    executorGlobDefinition,
    new ExecutorGlobAdapter(dependencies.executor),
    createCapabilityAdapterManifest(executorGlobDefinition)
  )
  registry.register(
    executorGrepDefinition,
    new ExecutorGrepAdapter(dependencies.executor),
    createCapabilityAdapterManifest(executorGrepDefinition)
  )
  registry.register(
    gitRunDefinition,
    new GitRunAdapter(dependencies.executor),
    createCapabilityAdapterManifest(gitRunDefinition)
  )
  registry.register(
    internetSearchDefinition,
    new InternetSearchAdapter(dependencies.executor),
    createCapabilityAdapterManifest(internetSearchDefinition)
  )
  registry.register(
    openInFileManagerDefinition,
    new ExecutorOpenInFileManagerAdapter(dependencies.executor),
    createCapabilityAdapterManifest(openInFileManagerDefinition)
  )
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
    const definition = skillDefinition(skill)
    registry.register(
      definition,
      new SkillInstructionAdapter(skill),
      createCapabilityAdapterManifest(definition)
    )
  }
  registry.register(
    lspRequestDefinition,
    new LspRequestAdapter(dependencies.lspSettings, dependencies.lspPool),
    createCapabilityAdapterManifest(lspRequestDefinition, HarnessConfigSchema.properties.lspServers)
  )
  return { refreshWorkspaceSkills: registerWorkspaceSkills }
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
  #skills: ReadonlyMap<string, ProjectSkill>

  constructor(
    private readonly registry: CapabilityRegistry,
    private readonly store: LensStore,
    private readonly settings: (() => { readonly searchResultMaxTokens: number }) | undefined,
    private readonly policyForCapability?: (agentId: string, capabilityId: string) => PolicyValue | undefined,
    skills: ReadonlyMap<string, ProjectSkill> = new Map(),
    private readonly logs?: StructuredLogRecorder
  ) {
    this.#skills = skills
  }

  replaceSkills(skills: ReadonlyMap<string, ProjectSkill>): void {
    this.#skills = skills
  }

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
            const skill = this.#skills.get(capabilityId)
            if (skill === undefined) return []
            const loadedSkill = loadProjectSkill(skill)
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
      workspacePaths: input.workspacePaths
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

function skillDefinition(skill: ProjectSkill | LoadedProjectSkill): CapabilityDefinition {
  return {
    id: skill.id,
    version: skill.version,
    name: skill.name,
    kind: 'skill',
    shortDescription: `Project instruction Skill from ${skill.relativePath}.`,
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
  constructor(private readonly skill: ProjectSkill) {}

  execute(): Promise<AdapterOutput> {
    const loaded = loadProjectSkill(this.skill)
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
    const cwd = lspProjectPath(input.workspacePaths, server.project ?? '.')
    const method = String(input.arguments.method)
    const result = await this.pool.execute({
      serverId,
      command: server.command,
      args: server.args ?? [],
      workspacePaths: input.workspacePaths,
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

function normalizeSlashCommand(value: string): string {
  const normalized = value.trim().replace(/^\/+/, '')
  if (!/^[A-Za-z0-9._:-]{1,128}$/u.test(normalized)) {
    throw lensError('SLASH_COMMAND_NOT_FOUND', 'The slash command name is invalid.', 422)
  }
  return normalized
}

function positiveLimit(value: unknown, fallback: number): number {
  return Number.isSafeInteger(value) && Number(value) > 0 ? Number(value) : fallback
}
