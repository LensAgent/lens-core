<!-- Hallmark · pre-emit critique: P5 H5 E5 S5 R4 V4 -->

# 01 技术栈与模块

本册定义运行时、模块、Port、插件、配置和启动顺序。

## 1. 技术基线

| 领域 | v1 基线 |
|---|---|
| 语言 | TypeScript、ESM、`strict` |
| 运行时 | Node.js 优先，Bun 兼容 |
| 平台 | Windows 11 x64 和 Linux x64 |
| HTTP | Fastify |
| Schema | TypeBox 和 Ajv |
| 数据库 | SQLite WAL、单连接 Store Actor |
| 模型 | AI SDK Provider Adapter；`provider/model` 引用 |
| Worker | 普通 OS 子进程 |
| 日志 | 结构化日志，接收器暂定 |

仓库加入实现后，`package.json` 和锁文件固定准确版本。架构文档不得编造尚不存在的安装命令。

## 2. Node.js 与 Bun

`entry/node.ts` 和 `entry/bun.ts` 必须调用同一个 `launch.ts`。共享模块不得：

- 导入 `bun:*`。
- 读取 `process.versions.bun` 后改变业务行为。
- 为 SQLite、Policy、Context、分区或插件建立运行时专用分支。

入口可以处理运行时和平台专用的信号、打包和启动参数。Port Adapter 可以处理 API 差异，但必须通过同一合同测试。

Node.js 是默认开发、CI 和发布入口。Bun 兼容测试验证相同的 HTTP、数据库、插件和 Worker 合同。

## 3. TypeScript 规则

`tsconfig.json` 必须开启：

```json
{
  "compilerOptions": {
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "exactOptionalPropertyTypes": true,
    "module": "NodeNext",
    "moduleResolution": "NodeNext"
  }
}
```

合同类型使用只读字段。模块不得通过共享可变对象传递业务状态。

## 4. 模块 Port

| Port | 主要方法 |
|---|---|
| `AccessPort` | `identifyClient`、`authorizeRequest` |
| `ConfigPort` | `getCurrent`、`subscribe`、`validate` |
| `PluginPort` | `discover`、`load`、`activate` |
| `TaskPort` | `createTask`、`createAgent`、`forkAgent` |
| `AgentPort` | `enqueue`、`startRun`、`cancelRun` |
| `ContextPort` | `build`、`edit`、`setOverride`、`reorder`、`resetProjection`、`compactBefore`、`fork` |
| `ModelPort` | `prepareAttempt`、`stream`、`abort`；支持 `agent|compaction|auto_review` |
| `TokenizerPort` | `count`；v1 只提供接口和 unavailable 实现 |
| `ProviderCachePort` | `annotateEligibleSegments`、`readCacheUsage` |
| `CapabilityPort` | `resolve`、`buildCatalog`、`loadForAgent`、`buildAttemptManifest`、`refreshAgent` |
| `PolicyPort` | `decide` |
| `ConcurrencyPort` | `analyze`、`isConcurrencySafe` |
| `ExecutionPort` | `execute`、`cancel` |
| `ResultPort` | `normalize`、`storeArtifact` |
| `StorePort` | `executeCommand`、`readSnapshot` |
| `EventPort` | `publish`、`subscribe` |
| `LogPort` | `write` |

Port 返回数据，不返回数据库句柄、Fastify 对象或运行时 SDK 对象。

## 5. 依赖方向

- `contracts` 不依赖其他业务包。
- Access 只依赖合同和业务入口 Port。
- Agent Runtime 可以依赖 Context、Model、Capability、Policy 和 Store Port。
- Context 不得启动 Worker。
- Context 只能通过 `TokenizerPort` 请求 token 计数。v1 核心不得启动外部 tokenizer。
- Provider Cache Adapter 不得修改 Context Builder 生成的正文或 Schema。
- Policy 不得修改 Call。
- Scheduler 不得直接执行 Adapter。
- Execution 不得访问 SQLite。
- Store 不得调用模型、Worker、插件 Hook 或文件解析器。
- Observability 不得驱动业务状态。

插件只能通过 Plugin SDK 和公开 Port 连接 Harness。插件不得导入 Server 私有路径。

## 6. Config Runtime

v1 使用两个本地文件：

- `config/lens.jsonc`：Harness 配置。
- `config/pair.json`：客户端白名单。

Policy 预设使用单值映射。例如：

```json
{
  "policyPresets": {
    "Read": {
      "capabilities": {
        "subagent_create": "read_only"
      }
    }
  }
}
```

每个 Capability 只能保存 `read_only`、`workspace_write`、`external`、`ask` 或 `auto_approve` 中的一个值。UI 使用单选控件编辑该值。预设名称不改变映射含义。

Config Runtime 使用完整文件替换：

1. 读取文件。
2. 解析 JSONC。
3. 校验 Schema。
4. 生成配置摘要。
5. 原子替换内存中的当前配置。
6. 发布已应用字段和待重启字段。

解析失败时，Config Runtime 保留最后一次有效配置。它不得发布部分配置。

Config Runtime 分别保存观察到的 `file_digest` 和当前 effective config 的 `active_config_digest`。合法文件同时修改 hot 与 restart-only 字段时，effective config 使用新 hot 值和当前进程仍在使用的旧 restart-only 值。待重启值只进入 `pending_restart`。下一次启动成功读取完整文件后，这些值才进入 effective config。Context、ModelAttempt、缓存键、Runtime Snapshot 和 SSE 中的 `config_digest` 都指 `active_config_digest`。`file_digest` 始终覆盖磁盘原文。无效候选文件只改变 `file_digest` 和校验诊断，不得使 effective config 或其摘要变化。

UI 写入配置时，应使用临时文件和原子 rename。UI 应比较读取时的摘要和当前摘要。Agent 可以直接修改文件。配置 Skill 必须要求 Agent 在写入前重新读取文件。

发行包必须提供一个配置 Skill。该 Skill 必须说明配置文件路径、当前 Schema、重读要求、修改步骤、热加载字段和重启字段。Skill 只指导 Agent 修改 `config/lens.jsonc`，不建立第二份配置来源。

### 6.1 热加载字段

以下字段可以热加载：

- Policy 预设。
- Provider、fallback、Model Role 和 `model_reasoning_effort` 默认值。
- Worker 超时和输出限制。
- 每 Step 和实例全局并发上限。
- Tool Result Budget、`snip`、`microcompact` 和 Context Collapse 的预算。
- Context 输出预留、安全余量和 Provider Prompt Cache 提示。
- Capability Catalog View 和 Capability 搜索结果预算。
- Preserved Segment token/byte 软预算、Compaction 模型和 Compaction 配置。
- Auto Review goal byte 预算。
- 新 Agent 的 Capability 自动分配规则。
- 日志级别和暂定事件选项。
- Task 归档保留期、受控清理模式和 Runtime Snapshot 上限。

以下字段需要重启：

- 监听地址和端口。
- TLS 开关、证书和私钥。
- SQLite 路径。
- Artifact 目录。
- 插件目录和插件代码。
- 核心或插件 migration。

Config Runtime 必须报告 `applied_hot` 和 `pending_restart`。它不得假装已应用需要重启的字段。

Context Projection、Prompt 分段和 Compaction 在取得 Context preparation lock 后固定一次配置快照。热加载只影响之后开始的 Context preparation。已创建 ModelAttempt 的预算、Schema Manifest、Prefix Manifest 和缓存提示不得变化。Automatic Compaction 的阈值固定为上下文窗口的 90%，不是热加载字段。

### 6.2 Context 预算默认值

`config/lens.jsonc` 可以覆盖以下字段。任一字段缺失时，Config Runtime 使用对应核心默认值。

```json
{
  "contextBudget": {
    "outputReserveTokens": 16000,
    "safetyMarginTokens": 4096
  },
  "capabilityInput": {
    "catalogMaxTokens": 8000,
    "searchResultMaxTokens": 4000
  },
  "contextProjection": {
    "toolResultMaxTokens": 12000,
    "snip": {
      "triggerTokens": 16000,
      "retainedTokens": 8000
    },
    "microcompact": {
      "triggerTokens": 8000,
      "projectedTokens": 2000
    },
    "contextCollapse": {
      "triggerTokens": 12000,
      "projectedTokens": 2000
    }
  },
  "compaction": {
    "preservedSegmentTokens": 32000,
    "preservedSegmentBytes": 131072,
    "summaryMaxTokens": 8000
  },
  "autoReview": {
    "goalMaxBytes": 32768
  },
  "providerPromptCache": {
    "enabled": true,
    "minimumEligiblePrefixTokens": 1024
  }
}
```

token 配置值是固定 token 数，不按模型窗口缩放，也不使用模型档案。`preservedSegmentBytes` 是 UTF-8 byte 数，默认值为 131072。`autoReview.goalMaxBytes` 也是 UTF-8 byte 数，默认值为 32768。所有预算值必须是正整数。`retainedTokens` 和两个 `projectedTokens` 不得大于对应 `triggerTokens`。Catalog 或搜索结果超过软预算时保留完整 Entry 边界、明确省略计数和继续搜索提示，不截断单个 Entry。`outputReserveTokens + safetyMarginTokens` 不小于模型窗口时，本次 Context Build 返回 `MODEL_CONTEXT_LIMIT`，不得静默缩小用户配置。无效覆盖使整个新配置失效。

Context Budget Plan 使用 Provider 声明的窗口、对应 tokenizer 和这两个预留值计算最终输入硬上限。Provider 缺少可靠窗口或 tokenizer 时，Plan 必须标记预算不精确；系统可以继续发送未被确认超限的请求，但不得宣称已完成硬上限证明。Automatic Compaction 仍只使用 Level 2 规定的可靠 usage 90% admission。

`providerPromptCache.enabled=false` 时，Provider Cache Adapter 原样透传输入。`minimumEligiblePrefixTokens` 只控制是否增加缓存提示，不得改变段正文、段顺序或 ModelAttempt 的业务语义。

省略 `modelRoles.compactor` 时，手动、Automatic 和 Reactive Compaction 使用 `modelRoles.default`。Compact Fork 优先使用请求中的 Child Model Reference。请求未指定 Child Model Reference 时，它使用 Parent 当前模型。

### 6.3 Provider 与 Model Role

核心使用 AI SDK Provider 包。首发包包括：

- `@ai-sdk/openai-compatible`
- `@ai-sdk/openai`
- `@ai-sdk/anthropic`

插件可以注册其他 Provider Adapter。每个 Adapter 必须声明 package、factory、配置 Schema、缓存提示能力、usage 可靠性和错误映射。核心不得假定第三方包使用相同 factory export。

配置使用以下结构。该结构参考 OpenCode 的 Provider 分组方式，但字段和语义由 Lens 定义。

```json
{
  "providers": {
    "openai": {
      "adapter": "@ai-sdk/openai",
      "options": {
        "apiKey": { "env": "OPENAI_API_KEY" }
      },
      "models": {
        "gpt-5": {
          "providerModelId": "gpt-5",
          "contextWindowTokens": 400000
        }
      }
    },
    "local": {
      "adapter": "@ai-sdk/openai-compatible",
      "options": {
        "baseURL": "http://127.0.0.1:11434/v1",
        "apiKey": { "env": "LOCAL_MODEL_API_KEY", "optional": true }
      },
      "models": {
        "gpt-5": { "providerModelId": "gpt-5" }
      }
    }
  },
  "modelRoles": {
    "default": "openai/gpt-5",
    "compactor": "openai/gpt-5",
    "auto-review": "openai/gpt-5"
  },
  "providerRouting": {
    "retry": { "maxAttempts": 2 },
    "fallback": ["local/gpt-5"]
  },
  "tokenizer": {
    "mode": "unavailable"
  }
}
```

Provider ID 长度为 1 至 128，必须匹配 `[a-z0-9][a-z0-9._-]*`，并且不得包含 `/`。Model Reference 总长度不超过 512，使用第一个 `/` 分隔 Provider ID 和 Provider 内模型 ID。Provider 内模型 ID 非空，不得包含 ASCII control 或 whitespace，但可以包含 `/`。`openai/gpt-5` 与 `local/gpt-5` 是不同模型。

`apiKey.env` 只保存环境变量名称。Config Runtime 在调用 Adapter 前读取环境变量。Snapshot、HTTP 响应和日志不得返回 secret 值。Adapter Schema 可以把其他字段标记为 secret。

`modelRoles.default` 必须存在。`compactor` 和 `auto-review` 省略时使用 `default`。三个 Model Role 都通过相同 `ModelPort`、Provider Adapter、retry/fallback 和错误归一化路径执行。Compactor 和 Auto Review 不加载 Capability Schema，也不解析 Tool block。

`TokenizerPort` 预留外部程序输入和输出合同。输入包含 Model Reference、Provider-neutral 内容和稳定序列化版本。输出包含 token 数、tokenizer ID 和可靠性。v1 核心固定返回 `unavailable`，且不得启动外部程序。配置中除 `mode=unavailable` 外的值必须返回 `CONFIG_INVALID`。

### 6.4 历史保留

```json
{
  "historyRetention": {
    "purgeMode": "manual",
    "purgeArchivedAfterDays": null
  },
  "snapshot": {
    "maxRuntimeEntities": 50000,
    "pageSizeDefault": 100,
    "pageSizeMax": 500
  },
  "sse": {
    "heartbeatIntervalMs": 15000,
    "maxBufferedEvents": 1024,
    "maxBufferedBytes": 1048576
  }
}
```

`purgeMode` 为 `manual|after_days`。`after_days` 要求 `purgeArchivedAfterDays` 为正整数。受控清理仍必须通过 Store 引用检查。达到 Runtime Snapshot 上限时，Access 返回 `SNAPSHOT_TOO_LARGE` 和归档建议，不得静默截断。

`historyRetention` 只清理已归档 Task 图。v1 永久保留全局 Direct Call 及其 Result 和 Artifact，以维持幂等重放与审计。实现必须把该行为视为存储增长限制，不能把 Direct Call 误纳入 Task 清理。

`heartbeatIntervalMs` 范围为 1000 至 60000。`maxBufferedEvents` 范围为 16 至 10000。`maxBufferedBytes` 范围为 65536 至 16777216。Event Bus 对每个订阅者分别应用两个缓冲上限。

## 7. Plugin Runtime

Harness 插件是受信任扩展。一个插件由清单、ESM 入口和可选资源组成。

```ts
export interface LensPluginManifest {
  readonly id: string
  readonly version: string
  readonly engines: {
    readonly node: string
    readonly bun?: string
  }
  readonly entry: string
  readonly capabilities?: readonly CapabilityContribution[]
  readonly migrations?: readonly PluginMigrationDescriptor[]
}
```

插件可以注册：

- Harness Port 实现或装饰器。
- Fastify Route。
- UI 扩展清单。
- 配置 Schema。
- SQLite migration。
- Model 和 Execution Adapter。
- Context Builder Hook。
- Provider Cache Adapter。
- Capability Definition。
- 并发分析器和 Result normalizer。

插件可以修改整个软件行为。用户负责插件来源和兼容性。Harness 不隔离插件代码。

### 7.1 Capability 自动分配

插件可以为其 Capability 声明自动分配规则。Plugin Runtime 在创建新 Agent 时合并：

1. 核心默认分配。
2. 插件自动分配。
3. 用户配置覆盖。

既有 Agent 不自动取得新增或变化的 Assigned Capability。用户必须调用 `RefreshAgentCapabilities`。刷新只允许在 Agent 没有非终态 Run 时执行，并使用当时已加载的 Registry。`LoadAgentCapabilities` 只能把 Assigned 集合中的 Definition 加入 Loaded 集合，并从下一次 eligible `initial|reactive_compaction` ModelAttempt 生效；`provider_retry|fallback` 继续使用固定 Manifest。加载不要求 Agent 空闲，也不能重建 Assignment。

### 7.2 Plugin Hook 规则

- Hook 必须声明执行阶段。
- 事务前 Hook 可以解析和校验，但不能写数据库。
- Store 事务内不执行 Plugin Hook。
- 提交后 Hook 失败只写日志和 RuntimeEvent。
- 插件 migration 必须有稳定的插件 ID 和单调版本。
- 一个插件不能覆盖另一个插件的 migration 记录。
- 核心四层 Context Projection 不调用 Plugin Hook。声明兼容核心 Context 合同的 Builder Hook 只能根据声明输入执行本地确定性转换，不得调用模型、网络、Worker 或其他外部服务。它可以在投影前提供临时输入，也可以在最终映射后读取诊断，但不得插入到四层之间或改变固定顺序。不满足该规则的插件必须声明偏离 Level 2 Preview/Projection 不变量。
- Plugin Compactor 或 Memory 扩展不得建立隐藏 Prompt 输入。持久内容必须物化为 Message、Artifact 或 Capability Definition；临时 Hook 输出必须成为带插件 ID 的命名 Prompt 段，并进入本次 Prefix Manifest 和 Context Build 预览。

## 8. Worker

Execution Runtime 为进程类 Capability 启动普通子进程。Worker 使用长度前缀 JSON 或等价的结构化协议。

```ts
export interface WorkerRequest {
  readonly callId: string
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
  readonly timeoutMs: number
  readonly outputLimitBytes: number
}
```

Worker 返回退出码、signal、stdout、stderr、耗时和 Artifact 清单。Execution Runtime 必须限制 stdout、stderr 和总输出。

Worker 与 Server 使用相同的 OS 用户权限。Harness 不承诺文件、网络、凭据或系统调用隔离。

## 9. 启动顺序

1. 读取启动参数。
2. 读取并校验 `config/lens.jsonc`。
3. 按已校验的 listener 和 TLS 配置绑定 HTTP 或 HTTPS，并进入 health-only 模式。启用 TLS 时不得回退到 HTTP。绑定失败使进程退出。
4. 读取并校验 `pair.json`。
5. 发现插件并读取清单。
6. 加载插件声明和 migration。
7. 打开 SQLite。
8. 执行核心和插件 migration。
9. 构造模块和 Plugin Hook。
10. 建立 Capability Registry。
11. 执行 Recovery。
12. 启动 Scheduler，并把已绑定 listener 原子切换到 full-ingress 模式。

health-only 模式只处理 `/health/live` 和 `/health/ready`。其他请求在 Access、Schema 或 Handler 之前返回当前 readiness 的 `503 ErrorEnvelope`，不得创建 `TrustedIngress`。步骤 4-11 失败时，不启动 Scheduler，也不开放业务 ingress；进程保留 health-only listener，让 `/health/ready` 暴露稳定阻断 code。配置在 listener 绑定前无效、TLS 初始化失败或端口绑定失败时，进程直接退出，此时不能承诺 Health Route 可达。

## 10. 关闭顺序

1. 停止接受新请求。
2. 关闭新的模型和 Call 派发。
3. 关闭 SSE 订阅。
4. 取消模型流和 Worker。
5. 等待配置的宽限期。
6. 使用 `FinalizeShutdown` 提交可确认的终态。
7. 关闭 Store。
8. 关闭日志接收器。

shutdown 开始后，Runtime 禁止 retry、fallback、Reactive Compaction、Auto Review retry、新 Step 和新 Call 派发。宽限期内已经确认完成的操作仍按正常完成路径提交。无法确认结果的执行中 Call 和 Provider 请求保持非终态，并在下次启动时由 Recovery 处理。

该顺序是普通 Cancel 规则的 Server shutdown 特例。Server 在发送取消后等待宽限期，并在宽限期后提交可以确认的终态。普通用户 Cancel 仍先提交终态，再发送取消信号。
