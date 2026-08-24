import { Type, type Static } from '@sinclair/typebox'

const PositiveInt = Type.Integer({ minimum: 1 })
const NullableString = Type.Union([Type.String(), Type.Null()])
const ReasoningEffortSchema = Type.String({
  minLength: 1,
  maxLength: 64,
  pattern: '^[A-Za-z0-9._:-]+$'
})
const PolicyPresetNameSchema = Type.String({ minLength: 1, maxLength: 256 })
const SecretReference = Type.Union([
  Type.String({ minLength: 1 }),
  Type.Object(
    {
      env: Type.String({ minLength: 1 }),
      optional: Type.Optional(Type.Boolean())
    },
    { additionalProperties: false }
  )
])

const McpServerIdSchema = Type.String({
  minLength: 1,
  maxLength: 64,
  pattern: '^[a-z0-9][a-z0-9._-]{0,63}$'
})
const McpHeaderNameSchema = Type.String({
  minLength: 1,
  maxLength: 128,
  pattern: "^[!#$%&'*+\\-.^_`|~0-9A-Za-z]+$"
})
const McpServerSchema = Type.Object({
  endpoint: Type.String({ minLength: 1, maxLength: 2048 }),
  headers: Type.Optional(Type.Record(McpHeaderNameSchema, SecretReference)),
  timeoutMs: Type.Optional(PositiveInt),
  outputLimitBytes: Type.Optional(PositiveInt)
}, { additionalProperties: false })

const LspServerIdSchema = Type.String({
  minLength: 1,
  maxLength: 64,
  pattern: '^[a-z0-9][a-z0-9._-]{0,63}$'
})
const LspServerSchema = Type.Object({
  command: Type.String({ minLength: 1, maxLength: 4096 }),
  args: Type.Optional(Type.Array(Type.String({ maxLength: 4096 }), { maxItems: 64 })),
  workspace: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
  initializationOptions: Type.Optional(Type.Unknown()),
  maxFrameBytes: Type.Optional(Type.Integer({ minimum: 1024, maximum: 67108864 })),
  maxBufferBytes: Type.Optional(Type.Integer({ minimum: 4096, maximum: 134217728 }))
}, { additionalProperties: false })

export type ModelReference = `${string}/${string}`

const ModelReferenceSchema = Type.String({ minLength: 3, maxLength: 512, pattern: '^[^/]+/.+$' })

const ProviderRoutingSchema = Type.Object({
  retryMaxAttempts: PositiveInt,
  fallback: Type.Array(ModelReferenceSchema, { maxItems: 16, uniqueItems: true })
}, { additionalProperties: false })

const RoleProperties = {
  model: ModelReferenceSchema,
  modelReasoningEffort: ReasoningEffortSchema,
  policyPreset: Type.Union([PolicyPresetNameSchema, Type.Null()]),
  capabilities: Type.Array(Type.String({ minLength: 1 }), { uniqueItems: true }),
  contextStrategy: NullableString,
  providerRouting: ProviderRoutingSchema
} as const

const RoleSchema = Type.Object(RoleProperties, { additionalProperties: false })

const AgentProfileSchema = Type.Object({
  role: Type.Union([Type.Literal('agent'), Type.Literal('subagent')]),
  ...RoleProperties
}, { additionalProperties: false })

export type RuntimeRoleConfig = Static<typeof RoleSchema>
export type AgentProfileConfig = Static<typeof AgentProfileSchema>

const ContextProjectionSchema = Type.Object({
  toolResultMaxTokens: Type.Optional(PositiveInt),
  snip: Type.Optional(Type.Object({
    triggerTokens: PositiveInt,
    retainedTokens: PositiveInt
  }, { additionalProperties: false })),
  microcompact: Type.Optional(Type.Object({
    triggerTokens: PositiveInt,
    projectedTokens: PositiveInt
  }, { additionalProperties: false })),
  contextCollapse: Type.Optional(Type.Object({
    triggerTokens: PositiveInt,
    projectedTokens: PositiveInt
  }, { additionalProperties: false })),
  stageVersion: Type.Optional(Type.String({ minLength: 1 }))
}, { additionalProperties: false })

const CompactionSchema = Type.Object({
  preservedSegmentTokens: Type.Optional(PositiveInt),
  preservedSegmentBytes: Type.Optional(PositiveInt),
  summaryMaxTokens: Type.Optional(PositiveInt)
}, { additionalProperties: false })

const UniversalTokenizerSchema = Type.Object({
  mode: Type.Literal('universal_tel'),
  version: Type.Literal(1)
}, { additionalProperties: false })

const LegacyTokenizerSchema = Type.Object({
  mode: Type.Literal('unavailable')
}, { additionalProperties: false })

const ProviderModelSchema = Type.Object(
  {
    contextWindowTokens: Type.Optional(PositiveInt),
    usageReliable: Type.Optional(Type.Boolean()),
    cacheSupported: Type.Optional(Type.Boolean()),
    programmaticToolCallingSupported: Type.Optional(Type.Boolean()),
    harnessProfile: Type.Optional(Type.String({ minLength: 1 }))
  },
  { additionalProperties: false }
)

export type ProviderModelConfig = Static<typeof ProviderModelSchema>
export type McpServerConfig = Static<typeof McpServerSchema>
export type LspServerConfig = Static<typeof LspServerSchema>

const ProviderSchema = Type.Object(
  {
    adapter: Type.Union([
      Type.Literal('@ai-sdk/openai'),
      Type.Literal('@ai-sdk/openai-compatible'),
      Type.Literal('@ai-sdk/anthropic')
    ]),
    options: Type.Intersect([
      Type.Object({ apiKey: Type.Optional(SecretReference) }),
      Type.Record(Type.String(), Type.Unknown())
    ]),
    models: Type.Record(Type.String({ minLength: 1 }), ProviderModelSchema)
  },
  { additionalProperties: false }
)

const PolicyValueSchema = Type.Union([
  Type.Literal('read_only'),
  Type.Literal('workspace_write'),
  Type.Literal('external'),
  Type.Literal('ask'),
  Type.Literal('auto_approve')
])

const PersistenceSchema = Type.Object({
  eventLog: Type.Optional(Type.Object({
    enabled: Type.Optional(Type.Boolean()),
    path: Type.Optional(Type.String({ minLength: 1 })),
    fsync: Type.Optional(Type.Boolean())
  }, { additionalProperties: false })),
  contentStore: Type.Optional(Type.Object({
    mode: Type.Optional(Type.Union([
      Type.Literal('filesystem'),
      Type.Literal('content_addressed')
    ]))
  }, { additionalProperties: false }))
}, { additionalProperties: false })

const ObservabilitySchema = Type.Object({
  logs: Type.Optional(Type.Object({
    enabled: Type.Optional(Type.Boolean()),
    path: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
    maxFileBytes: Type.Optional(Type.Integer({ minimum: 65536, maximum: 1073741824 })),
    maxFiles: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
    retentionDays: Type.Optional(Type.Integer({ minimum: 1, maximum: 3650 }))
  }, { additionalProperties: false })),
  traces: Type.Optional(Type.Object({
    capacity: Type.Optional(Type.Integer({ minimum: 1, maximum: 100000 }))
  }, { additionalProperties: false }))
}, { additionalProperties: false })

export const HarnessConfigSchema = Type.Object(
  {
    listen: Type.Object(
      { host: Type.String({ minLength: 1 }), port: Type.Integer({ minimum: 1, maximum: 65535 }) },
      { additionalProperties: false }
    ),
    tls: Type.Object(
      { enabled: Type.Boolean(), certFile: NullableString, keyFile: NullableString },
      { additionalProperties: false }
    ),
    database: Type.Object({ path: Type.String({ minLength: 1 }) }, { additionalProperties: false }),
    artifacts: Type.Object({ directory: Type.String({ minLength: 1 }) }, { additionalProperties: false }),
    persistence: Type.Optional(PersistenceSchema),
    observability: Type.Optional(ObservabilitySchema),
    mcpServers: Type.Optional(Type.Record(McpServerIdSchema, McpServerSchema)),
    lspServers: Type.Optional(Type.Record(LspServerIdSchema, LspServerSchema)),
    providers: Type.Record(Type.String({ minLength: 1 }), ProviderSchema),
    modelHarnessProfiles: Type.Optional(Type.Record(
      Type.String({ minLength: 1 }),
      Type.Object({
        version: PositiveInt,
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
          reasoningStateRoundTrip: Type.Union([
            Type.Literal('required'), Type.Literal('optional'), Type.Literal('forbidden')
          ]),
          thinkingContinuation: Type.Union([
            Type.Literal('required'), Type.Literal('optional'), Type.Literal('forbidden')
          ]),
          toolResultOrder: Type.Literal('call_ordinal'),
          structuredOutput: Type.Union([Type.Literal('supported'), Type.Literal('unsupported')]),
          toolDescriptionStyle: Type.String({ minLength: 1 }),
          recoveryConstraints: Type.Object({
            partialResponseResume: Type.Literal('forbidden'),
            preserveReasoningState: Type.Boolean()
          }, { additionalProperties: false })
        }, { additionalProperties: false }),
        ptc: Type.Optional(Type.Object({
          enabledByDefault: Type.Optional(Type.Boolean()),
          maxToolCalls: Type.Optional(PositiveInt),
          schemaVersion: Type.Optional(Type.String({ minLength: 1 })),
          instruction: Type.Optional(Type.String({ minLength: 1 }))
        }, { additionalProperties: false })),
        effort: Type.Object({
          allowed: Type.Array(ReasoningEffortSchema, { minItems: 1, uniqueItems: true }),
          default: ReasoningEffortSchema
        }, { additionalProperties: false }),
        cache: Type.Object({
          enabledByDefault: Type.Boolean(),
          minimumEligiblePrefixTokens: PositiveInt,
          maximumBreakpoints: Type.Integer({ minimum: 0 }),
          segmentStability: Type.Record(Type.String({ minLength: 1 }), Type.Union([
            Type.Literal('stable'), Type.Literal('dynamic'), Type.Literal('unknown')
          ]))
        }, { additionalProperties: false })
      }, { additionalProperties: false })
    )),
    roles: Type.Object(
      {
        agent: RoleSchema,
        subagent: RoleSchema,
        compactor: RoleSchema,
        'auto-review': RoleSchema
      },
      { additionalProperties: false }
    ),
    agentProfiles: Type.Optional(Type.Record(
      Type.String({ minLength: 1, maxLength: 128, pattern: '^[a-z0-9][a-z0-9._-]{0,127}$' }),
      AgentProfileSchema
    )),
    tokenizer: Type.Union([UniversalTokenizerSchema, LegacyTokenizerSchema]),
    policyPresets: Type.Record(
      PolicyPresetNameSchema,
      Type.Object(
        { capabilities: Type.Record(Type.String({ minLength: 1 }), PolicyValueSchema) },
        { additionalProperties: false }
      )
    ),
    concurrency: Type.Object(
      { instanceMax: PositiveInt, perStepMax: PositiveInt, perAdapterMax: PositiveInt },
      { additionalProperties: false }
    ),
    worker: Type.Object(
      { timeoutMs: PositiveInt, outputLimitBytes: PositiveInt },
      { additionalProperties: false }
    ),
    contextBudget: Type.Optional(
      Type.Object(
        { outputReserveTokens: PositiveInt, safetyMarginTokens: PositiveInt },
        { additionalProperties: false }
      )
    ),
    capabilityInput: Type.Optional(
      Type.Object(
        { catalogMaxTokens: PositiveInt, searchResultMaxTokens: PositiveInt },
        { additionalProperties: false }
      )
    ),
    contextProjection: Type.Optional(ContextProjectionSchema),
    compaction: Type.Optional(CompactionSchema),
    autoReview: Type.Object({
      timeoutMs: PositiveInt,
      goalMaxBytes: PositiveInt
    }, { additionalProperties: false }),
    executive: Type.Object({
      verification: Type.Array(Type.Object({
        id: Type.String({ minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]*$' }),
        description: Type.String({ minLength: 1, maxLength: 16384 })
      }, { additionalProperties: false }), { maxItems: 128 })
    }, { additionalProperties: false }),
    providerPromptCache: Type.Optional(Type.Object({
      enabled: Type.Optional(Type.Boolean()),
      minimumEligiblePrefixTokens: Type.Optional(PositiveInt),
      maximumBreakpoints: Type.Optional(Type.Integer({ minimum: 0 }))
    }, { additionalProperties: false })),
    historyRetention: Type.Object(
      {
        purgeMode: Type.Union([Type.Literal('manual'), Type.Literal('after_days')]),
        purgeArchivedAfterDays: Type.Union([PositiveInt, Type.Null()])
      },
      { additionalProperties: false }
    ),
    snapshot: Type.Object(
      { maxRuntimeEntities: PositiveInt, pageSizeDefault: PositiveInt, pageSizeMax: PositiveInt },
      { additionalProperties: false }
    ),
    sse: Type.Object(
      {
        heartbeatIntervalMs: Type.Integer({ minimum: 1000, maximum: 60000 }),
        maxBufferedEvents: Type.Integer({ minimum: 16, maximum: 10000 }),
        maxBufferedBytes: Type.Integer({ minimum: 65536, maximum: 16777216 })
      },
      { additionalProperties: false }
    )
  },
  { additionalProperties: false }
)

export type HarnessConfig = Static<typeof HarnessConfigSchema>

export function modelReferenceForProviderModel(providerId: string, modelId: string): ModelReference {
  return `${providerId}/${modelId}`
}

export function configuredModelForReference(
  config: Readonly<HarnessConfig>,
  reference: string
): ProviderModelConfig | undefined {
  const separator = reference.indexOf('/')
  if (separator <= 0) return undefined
  const providerId = reference.slice(0, separator)
  const modelId = reference.slice(separator + 1)
  return config.providers[providerId]?.models[modelId]
}

export const DEFAULT_CONTEXT_BUDGET = Object.freeze({
  outputReserveTokens: 16000,
  safetyMarginTokens: 4096,
  catalogMaxTokens: 8000,
  searchResultMaxTokens: 4000,
  toolResultMaxTokens: 12000,
  snipTriggerTokens: 16000,
  snipRetainedTokens: 8000,
  microcompactTriggerTokens: 8000,
  microcompactProjectedTokens: 2000,
  contextCollapseTriggerTokens: 12000,
  contextCollapseProjectedTokens: 2000,
  preservedSegmentTokens: 32000,
  preservedSegmentBytes: 131072,
  summaryMaxTokens: 8000,
  goalMaxBytes: 32768,
  minimumEligiblePrefixTokens: 1024
})
