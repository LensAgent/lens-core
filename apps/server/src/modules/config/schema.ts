import { Type, type Static } from '@sinclair/typebox'

const PositiveInt = Type.Integer({ minimum: 1 })
const NullableString = Type.Union([Type.String(), Type.Null()])
const SecretReference = Type.Object(
  {
    env: Type.String({ minLength: 1 }),
    optional: Type.Optional(Type.Boolean())
  },
  { additionalProperties: false }
)

const ProviderModelSchema = Type.Object(
  {
    providerModelId: Type.String({ minLength: 1 }),
    contextWindowTokens: Type.Optional(PositiveInt),
    usageReliable: Type.Optional(Type.Boolean()),
    cacheSupported: Type.Optional(Type.Boolean())
  },
  { additionalProperties: false }
)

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
    plugins: Type.Optional(
      Type.Object({ directory: Type.String({ minLength: 1 }) }, { additionalProperties: false })
    ),
    providers: Type.Record(Type.String({ minLength: 1 }), ProviderSchema),
    modelRoles: Type.Object(
      {
        default: Type.String({ minLength: 3 }),
        compactor: Type.Optional(Type.String({ minLength: 3 })),
        'auto-review': Type.Optional(Type.String({ minLength: 3 }))
      },
      { additionalProperties: false }
    ),
    providerRouting: Type.Object(
      {
        retry: Type.Object({ maxAttempts: PositiveInt }, { additionalProperties: false }),
        fallback: Type.Array(Type.String({ minLength: 3 }))
      },
      { additionalProperties: false }
    ),
    tokenizer: Type.Object({ mode: Type.Literal('unavailable') }, { additionalProperties: false }),
    policyPresets: Type.Record(
      Type.String({ minLength: 1 }),
      Type.Object(
        { capabilities: Type.Record(Type.String({ minLength: 1 }), PolicyValueSchema) },
        { additionalProperties: false }
      )
    ),
    defaults: Type.Object(
      {
        modelReasoningEffort: Type.String({ minLength: 1 }),
        policyPreset: Type.String({ minLength: 1 })
      },
      { additionalProperties: false }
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
    contextProjection: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
    compaction: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
    autoReview: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
    providerPromptCache: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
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
