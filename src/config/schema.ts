import { Type, type Static } from '@sinclair/typebox'

const NullableString = Type.Union([Type.String({ minLength: 1 }), Type.Null()])
const PositiveInteger = Type.Integer({ minimum: 1 })
const ReasoningEfforts = Type.Array(Type.String({ minLength: 1 }), { minItems: 1, uniqueItems: true })
const Secret = Type.Union([
  Type.String({ minLength: 1 }),
  Type.Object({ env: Type.String({ minLength: 1 }), optional: Type.Optional(Type.Boolean()) }, { additionalProperties: false })
])
const PromptCache = Type.Object({
  mode: Type.Union([Type.Literal('off'), Type.Literal('implicit'), Type.Literal('anthropic'), Type.Literal('openai-explicit')]),
  minimumEligiblePrefixTokens: Type.Optional(PositiveInteger),
  maximumBreakpoints: Type.Optional(Type.Integer({ minimum: 0, maximum: 4 })),
  positions: Type.Optional(Type.Array(Type.Union([Type.Literal('system'), Type.Literal('message'), Type.Literal('tool')]), { uniqueItems: true })),
  ttl: Type.Optional(Type.Union([Type.Literal('5m'), Type.Literal('1h'), Type.Literal('30m'), Type.Literal('12h')])),
  retention: Type.Optional(Type.Union([Type.Literal('in_memory'), Type.Literal('24h')]))
}, { additionalProperties: false })
const Routing = Type.Object({
  retryMaxAttempts: Type.Integer({ minimum: 1, maximum: 10 }),
  fallback: Type.Array(Type.String({ minLength: 3 }))
}, { additionalProperties: false })
const Role = Type.Object({
  model: NullableString,
  modelReasoningEffort: NullableString,
  policyPreset: NullableString,
  capabilities: Type.Array(Type.String({ minLength: 1 })),
  contextStrategy: NullableString,
  providerRouting: Routing
}, { additionalProperties: false })

const SegmentStability = Type.Union([Type.Literal('stable'), Type.Literal('dynamic'), Type.Literal('unknown')])
export const ModelHarnessProfileSchema = Type.Object({
  version: PositiveInteger,
  systemPrompt: Type.Object({
    sourceVersion: Type.String({ minLength: 1 }),
    content: Type.String({ minLength: 1 }),
    container: Type.Literal('system')
  }, { additionalProperties: false }),
  context: Type.Object({
    segmentOrder: Type.Array(Type.String({ minLength: 1 }), { minItems: 1, uniqueItems: true }),
    preserveProviderVisibleOrder: Type.Literal(true),
    allowExternalTransforms: Type.Literal(false)
  }, { additionalProperties: false }),
  semantics: Type.Object({
    reasoningStateRoundTrip: Type.Union([Type.Literal('required'), Type.Literal('optional'), Type.Literal('forbidden')]),
    thinkingContinuation: Type.Union([Type.Literal('required'), Type.Literal('optional'), Type.Literal('forbidden')]),
    toolResultOrder: Type.Literal('call_ordinal'),
    structuredOutput: Type.Union([Type.Literal('supported'), Type.Literal('unsupported')]),
    toolDescriptionStyle: Type.String({ minLength: 1 }),
    recoveryConstraints: Type.Object({
      partialResponseResume: Type.Literal('forbidden'),
      preserveReasoningState: Type.Boolean()
    }, { additionalProperties: false })
  }, { additionalProperties: false }),
  // Legacy hosted-PTC profile fields are accepted but no longer drive execution.
  ptc: Type.Optional(Type.Object({
    enabledByDefault: Type.Boolean(),
    maxToolCalls: PositiveInteger,
    schemaVersion: Type.String({ minLength: 1 }),
    instruction: Type.String({ minLength: 1 })
  }, { additionalProperties: false })),
  cache: Type.Object({
    enabledByDefault: Type.Boolean(),
    minimumEligiblePrefixTokens: PositiveInteger,
    maximumBreakpoints: Type.Integer({ minimum: 0 }),
    segmentStability: Type.Record(Type.String(), SegmentStability)
  }, { additionalProperties: false })
}, { additionalProperties: false })

export const ConfigSchema = Type.Object({
  listen: Type.Object({ host: Type.String({ minLength: 1 }), port: Type.Integer({ minimum: 1, maximum: 65535 }) }, { additionalProperties: false }),
  tls: Type.Object({ enabled: Type.Boolean(), certFile: NullableString, keyFile: NullableString }, { additionalProperties: false }),
  database: Type.Object({ path: Type.String({ minLength: 1 }) }, { additionalProperties: false }),
  pairPath: Type.Optional(Type.String({ minLength: 1, default: 'config/pair.json' })),
  // Upper bound on the ordered shutdown. Read only when a stop begins, so a change takes effect on
  // the next stop and this stays a hot setting rather than a restart-only one.
  shutdown: Type.Optional(Type.Object({
    graceMs: Type.Integer({ minimum: 0, maximum: 600000, default: 30000 })
  }, { additionalProperties: false })),
  executor: Type.Object({
    sharedFilesystem: Type.Optional(Type.Boolean({ default: false })),
    address: Type.String({ minLength: 1 }),
    identityPath: Type.Optional(Type.String({ minLength: 1 })),
    credentialPath: Type.Optional(Type.String({ minLength: 1 })),
    tls: Type.Optional(Type.Object({
      enabled: Type.Boolean(),
      caFile: Type.Optional(Type.String({ minLength: 1 })),
      certFile: Type.Optional(Type.String({ minLength: 1 })),
      keyFile: Type.Optional(Type.String({ minLength: 1 }))
    }, { additionalProperties: false }))
  }, { additionalProperties: false }),
  localExecutor: Type.Optional(Type.Object({
    address: Type.String({ minLength: 1 }),
    identityPath: Type.String({ minLength: 1 }),
    credentialPath: Type.Optional(Type.String({ minLength: 1 }))
  }, { additionalProperties: false })),
  executors: Type.Optional(Type.Record(Type.String({ pattern: '^(?!local$|remote$)[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$' }), Type.Object({
    name: Type.String({ minLength: 1, maxLength: 128 }),
    address: Type.String({ minLength: 1 }),
    identityPath: Type.String({ minLength: 1 }),
    credentialPath: Type.Optional(Type.String({ minLength: 1 })),
    sharedFilesystem: Type.Optional(Type.Boolean()),
    defaultWorkspacePath: Type.Optional(Type.String({ minLength: 1 })),
    tls: Type.Optional(Type.Object({
      enabled: Type.Boolean(), caFile: Type.Optional(Type.String({ minLength: 1 })),
      certFile: Type.Optional(Type.String({ minLength: 1 })), keyFile: Type.Optional(Type.String({ minLength: 1 }))
    }, { additionalProperties: false }))
  }, { additionalProperties: false }))),
  artifacts: Type.Object({ directory: Type.String({ minLength: 1 }) }, { additionalProperties: false }),
  persistence: Type.Optional(Type.Object({
    eventLog: Type.Optional(Type.Object({
      enabled: Type.Boolean(), path: Type.String({ minLength: 1 }), fsync: Type.Boolean()
    }, { additionalProperties: false })),
    contentStore: Type.Optional(Type.Object({ mode: Type.Union([Type.Literal('filesystem'), Type.Literal('content_addressed')]) }, { additionalProperties: false }))
  }, { additionalProperties: false })),
  observability: Type.Optional(Type.Object({
    logs: Type.Optional(Type.Object({
      enabled: Type.Boolean(),
      path: Type.String({ minLength: 1 }),
      maxFileBytes: PositiveInteger,
      maxFiles: PositiveInteger,
      retentionDays: PositiveInteger,
      maxQueuedRecords: Type.Optional(PositiveInteger),
      maxQueuedBytes: Type.Optional(PositiveInteger)
    }, { additionalProperties: false })),
    traces: Type.Optional(Type.Object({ capacity: PositiveInteger }, { additionalProperties: false }))
  }, { additionalProperties: false })),
  mcpServers: Type.Optional(Type.Record(Type.String({ pattern: '^[a-z0-9][a-z0-9._-]{0,63}$' }), Type.Union([
    Type.Object({
      transport: Type.Optional(Type.Literal('http')),
      endpoint: Type.String({ minLength: 1 }),
      headers: Type.Optional(Type.Record(Type.String(), Secret)),
      timeoutMs: Type.Optional(PositiveInteger),
      outputLimitBytes: Type.Optional(PositiveInteger)
    }, { additionalProperties: false }),
    Type.Object({
      transport: Type.Literal('stdio'),
      protocol: Type.Optional(Type.Union([Type.Literal('auto'), Type.Literal('legacy'), Type.Literal('2026-07-28')])),
      command: Type.String({ minLength: 1 }),
      args: Type.Optional(Type.Array(Type.String())),
      env: Type.Optional(Type.Record(Type.String(), Secret)),
      timeoutMs: Type.Optional(PositiveInteger),
      outputLimitBytes: Type.Optional(PositiveInteger)
    }, { additionalProperties: false })
  ]))),
  providers: Type.Record(Type.String({ minLength: 1 }), Type.Object({
    reasoningEfforts: Type.Optional(ReasoningEfforts),
    compactionThresholdTokens: Type.Optional(PositiveInteger),
    adapter: Type.Union([
      Type.Literal('@ai-sdk/openai'),
      Type.Literal('@ai-sdk/anthropic'),
      Type.Literal('@ai-sdk/google'),
      Type.Literal('@ai-sdk/openai-compatible')
    ]),
    options: Type.Object({
      apiKey: Type.Optional(Secret),
      baseURL: Type.Optional(Type.String({ minLength: 1 })),
      headers: Type.Optional(Type.Record(Type.String(), Type.String()))
    }, { additionalProperties: false }),
    promptCache: Type.Optional(PromptCache),
    models: Type.Record(Type.String({ minLength: 1 }), Type.Object({
      reasoningEfforts: Type.Optional(ReasoningEfforts),
      contextWindowTokens: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
      compactionThresholdTokens: Type.Optional(PositiveInteger),
      wireModel: Type.Optional(Type.String({ minLength: 1 })),
      serviceTier: Type.Optional(Type.Union([Type.Literal('auto'), Type.Literal('default'), Type.Literal('priority'), Type.Literal('flex')])),
      harnessProfile: Type.Optional(Type.String({ minLength: 1 })),
      usageReliable: Type.Optional(Type.Boolean()),
      cacheSupported: Type.Optional(Type.Boolean()),
      nativeWebSearch: Type.Optional(Type.Boolean()),
      catalogMetadata: Type.Optional(Type.Object({
        source: Type.Literal('models.dev'),
        sourceProviderId: Type.String({ minLength: 1, maxLength: 128, pattern: '^[a-z0-9][a-z0-9._-]*$' }),
        modelId: Type.String({ minLength: 1, maxLength: 512 }),
        fetchedAt: Type.String({ minLength: 1, maxLength: 64 }),
        contentDigest: Type.String({ pattern: '^[0-9a-f]{64}$' }),
        sourceUpdatedAt: Type.Union([Type.String({ maxLength: 64 }), Type.Null()]),
        contextWindowTokens: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })
      }, { additionalProperties: false })),
      promptCache: Type.Optional(PromptCache),
      // Legacy Provider flag; local PTC works without it.
      programmaticToolCallingSupported: Type.Optional(Type.Boolean())
    }, { additionalProperties: false }))
  }, { additionalProperties: false })),
  modelHarnessProfiles: Type.Optional(Type.Record(Type.String({ minLength: 1 }), ModelHarnessProfileSchema)),
  web: Type.Optional(Type.Object({
    search: Type.Optional(Type.Object({
      mode: Type.Union([Type.Literal('none'), Type.Literal('native'), Type.Literal('standalone'), Type.Literal('both')]),
      standalone: Type.Optional(Type.Object({
        backend: Type.Literal('exa'),
        livecrawl: Type.Optional(Type.Union([Type.Literal('fallback'), Type.Literal('preferred')])),
        type: Type.Optional(Type.Union([Type.Literal('auto'), Type.Literal('fast'), Type.Literal('deep')])),
        contextMaxCharacters: Type.Optional(Type.Integer({ minimum: 1, maximum: 1048576 }))
      }, { additionalProperties: false }))
    }, { additionalProperties: false })),
    fetch: Type.Optional(Type.Object({ enabled: Type.Boolean() }, { additionalProperties: false }))
  }, { additionalProperties: false })),
  roles: Type.Object({ agent: Role, subagent: Role, compactor: Role, 'auto-review': Role }, { additionalProperties: false }),
  tokenizer: Type.Object({ mode: Type.Literal('universal_tel'), version: Type.Integer({ minimum: 1 }) }, { additionalProperties: false }),
  policyPresets: Type.Record(Type.String({ minLength: 1 }), Type.Object({
    capabilities: Type.Record(Type.String(), Type.Union([
      Type.Literal('read_only'), Type.Literal('workspace_write'), Type.Literal('external'),
      Type.Literal('ask'), Type.Literal('auto_approve'), Type.Literal('full_access')
    ]))
  }, { additionalProperties: false })),
  concurrency: Type.Object({ instanceMax: PositiveInteger, perStepMax: PositiveInteger, perAdapterMax: PositiveInteger }, { additionalProperties: false }),
  worker: Type.Object({
    timeoutMs: Type.Integer({ minimum: 1, maximum: 86400000 }),
    outputLimitBytes: Type.Integer({ minimum: 1, maximum: 1073741824 }),
    terminal: Type.Optional(Type.Object({
      columns: Type.Optional(Type.Integer({ minimum: 2, maximum: 512 })),
      rows: Type.Optional(Type.Integer({ minimum: 2, maximum: 256 })),
      font: Type.Optional(Type.String({ minLength: 1, maxLength: 256, pattern: '\\S' })),
      fontSize: Type.Optional(Type.Number({ minimum: 6, maximum: 36 })),
      scale: Type.Optional(Type.Number({ minimum: 0.25, maximum: 2 }))
    }, { additionalProperties: false }))
  }, { additionalProperties: false }),
  contextBudget: Type.Optional(Type.Object({ outputReserveTokens: PositiveInteger, safetyMarginTokens: PositiveInteger }, { additionalProperties: false })),
  userPrompts: Type.Optional(Type.Object({
    system: Type.Optional(Type.Object({ version: PositiveInteger, content: Type.String({ maxLength: 32768 }) }, { additionalProperties: false })),
    initial: Type.Optional(Type.Object({ version: PositiveInteger, content: Type.String({ maxLength: 32768 }) }, { additionalProperties: false })),
    compaction: Type.Optional(Type.Object({ version: PositiveInteger, content: Type.String({ maxLength: 32768 }) }, { additionalProperties: false }))
  }, { additionalProperties: false })),
  localPtc: Type.Optional(Type.Object({ timeoutMs: PositiveInteger, maxToolCalls: PositiveInteger, nativeCapabilities: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { uniqueItems: true })) }, { additionalProperties: false })),
  slashCommands: Type.Optional(Type.Object({ llmVisible: Type.Array(Type.Literal('compact'), { uniqueItems: true }) }, { additionalProperties: false })),
  skills: Type.Optional(Type.Object({
    extraRoots: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { uniqueItems: true })),
    exclude: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { uniqueItems: true }))
  }, { additionalProperties: false })),
  capabilityInput: Type.Optional(Type.Object({ catalogMaxTokens: PositiveInteger, searchResultMaxTokens: PositiveInteger }, { additionalProperties: false })),
  contextProjection: Type.Optional(Type.Object({
    toolResultMaxTokens: Type.Optional(PositiveInteger),
    snip: Type.Optional(Type.Object({ triggerTokens: PositiveInteger, retainedTokens: PositiveInteger }, { additionalProperties: false })),
    microcompact: Type.Optional(Type.Object({ triggerTokens: PositiveInteger, projectedTokens: PositiveInteger }, { additionalProperties: false })),
    contextCollapse: Type.Optional(Type.Object({ triggerTokens: PositiveInteger, projectedTokens: PositiveInteger }, { additionalProperties: false })),
    stageVersion: Type.Optional(Type.String({ minLength: 1 }))
  }, { additionalProperties: false })),
  compaction: Type.Optional(Type.Object({
    // Accepted for existing configuration files; the retained tail is now fixed at 5000 tokens.
    preservedSegmentTokens: Type.Optional(PositiveInteger),
    preservedSegmentBytes: Type.Optional(PositiveInteger),
    summaryMaxTokens: PositiveInteger,
    idle: Type.Optional(Type.Object({
      enabled: Type.Boolean(),
      idleMs: Type.Optional(Type.Integer({ minimum: 60000, maximum: 604800000 })),
      thresholdPercent: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 }))
    }, { additionalProperties: false }))
  }, { additionalProperties: false })),
  autoReview: Type.Object({ timeoutMs: PositiveInteger, goalMaxBytes: PositiveInteger }, { additionalProperties: false }),
  executive: Type.Object({
    verification: Type.Array(Type.Object({
      id: Type.String({ minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9._:-]+$' }),
      description: Type.String({ minLength: 1, maxLength: 4096 })
    }, { additionalProperties: false }), { maxItems: 128 })
  }, { additionalProperties: false }),
  providerPromptCache: Type.Optional(Type.Object({
    enabled: Type.Boolean(), minimumEligiblePrefixTokens: PositiveInteger, maximumBreakpoints: Type.Integer({ minimum: 0 })
  }, { additionalProperties: false })),
  historyRetention: Type.Object({
    purgeMode: Type.Union([Type.Literal('manual'), Type.Literal('after_days')]),
    purgeArchivedAfterDays: Type.Union([PositiveInteger, Type.Null()]),
    idempotencyResponseDays: Type.Optional(Type.Integer({ minimum: 1, maximum: 3650 })),
    attemptRequestDays: Type.Optional(Type.Integer({ minimum: 1, maximum: 3650 })),
    attemptRequestMinPerAgent: Type.Optional(Type.Integer({ minimum: 1, maximum: 5000 }))
  }, { additionalProperties: false }),
  snapshot: Type.Object({ maxRuntimeEntities: PositiveInteger, pageSizeDefault: PositiveInteger, pageSizeMax: PositiveInteger }, { additionalProperties: false }),
  sse: Type.Object({
    heartbeatIntervalMs: Type.Integer({ minimum: 1000, maximum: 60000 }),
    maxBufferedEvents: Type.Integer({ minimum: 16, maximum: 10000 }),
    maxBufferedBytes: Type.Integer({ minimum: 65536, maximum: 16777216 })
  }, { additionalProperties: false })
}, { additionalProperties: false })

export type HarnessConfig = Static<typeof ConfigSchema>
export type ModelHarnessProfile = Static<typeof ModelHarnessProfileSchema>
