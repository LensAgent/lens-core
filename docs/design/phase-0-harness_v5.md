# Phase 0 · Harness 基础闭环

## VISION coverage

- Source: [VISION](../VISION.md) §2、§6.1–§6.2、§8.5；Phase 0 兼容边界见 [文档地图](../README.md#phase-0-边界)。
- Covers: `V-PROD-001`–`V-PROD-003`、`V-CTRL-005`–`V-CTRL-007`、`V-EVENT-001`、`V-EVENT-002`、`V-ACC-001`、`V-ACC-002`、`V-DERIVE-001`–`V-DERIVE-005`。
- Assumptions/open: `V-OPEN-004`、`V-OPEN-007` 及 Phase 0 相关 OD 允许本阶段使用 HTTP/SSE、内存 EventStore、fake model 和单 Run；这些不构成最终产品承诺。
- Deviations: 本文件明确是 Phase 0 子集，尚未实现完整 Project/Task/Thread、权限、审批、持久化和多 Agent；这些缺口不得反向修改 VISION 的目标模型。
- Validation: 本文测试与验收必须覆盖模型成功、非法调用、工具失败、模型错误、取消、SSE replay/live、断线恢复和稳定错误反馈，并标记未覆盖的全局能力。

> 状态：Phase 0 功能已完成并合入 dev；发布闭环待双人专项 review；仅适用于本阶段
>
> 本文是 Phase 0 当前的唯一计划与验收源。实现、审阅和收尾应以本文的目标、边界、接口、协议、测试和未决事项为准。

## 1. 目标

Phase 0 实现一个最小的 server-side **Harness**，证明 Lens 可以驱动一次模型–工具协作闭环：

1. 模型产生工具调用时，Harness 校验并调用已注册工具；
2. 工具结果回到模型，循环继续；
3. 模型不再产生工具调用时，本次 Run 正常完成；
4. 工具失败、工具调用非法、模型响应无效时，错误以模型可理解的形式反馈，并尽可能继续；
5. 客户端通过 HTTP 创建、查询、取消 Run，通过 SSE 观察并回放完整事件；
6. 所有行为都能用 fake model、deterministic tool 和自动化测试稳定复现。

Phase 0 验证“循环编排 + 错误恢复 + C-S 事件闭环”，不是完整 Lens 产品。

## 2. 范围

### 2.1 做

- Harness 循环核心与 typed `ModelPort`；
- server 启动时注入的静态 `ToolRegistry`；
- 无副作用 deterministic `echo` tool；
- Ajv + JSON Schema Draft-07 参数校验；
- 类型化错误反馈、事件记录和内存 EventStore；
- 单 server 单 active Run；
- 协作式取消；
- Express 5 HTTP/SSE adapter；
- HTTP history、SSE replay/live 和 `Last-Event-ID`；
- 仅用于人工观察的 Phase 0 Demo CLI；
- Node.js LTS、pnpm、ESM、TypeScript、Vitest；
- loopback HTTP server 和真实 ephemeral TCP 集成测试。

### 2.2 不做

- 真实模型 provider 或 provider-specific raw response parser；
- 文件、进程、网络等有副作用工具；
- 客户端动态上传工具或执行逻辑；
- Context、人工审批、暂停/恢复和执行前确认；
- 一次响应多个工具调用的顺序/并行执行；
- 最大轮次、重复错误熔断、工具 timeout 或强制终止；
- EventStore 持久化、重启恢复、retention/eviction；
- 多 Run 并发和队列；
- 远程 host、认证、CORS 和正式部署。

## 3. 术语与边界

- **Harness**：驱动一次模型–工具协作循环的 lens-core 核心，不等同于 HTTP server；
- **Run**：一次从任务输入开始，到 `completed`、`cancelled` 或 `failed` 结束的执行尝试；
- **Canonical Event**：描述 Run 生命周期或中间结果、可以按顺序回放的统一事件记录；
- **Server**：承载 Harness、ModelPort、ToolRegistry 和 EventStore，并提供 HTTP/SSE 的进程边界；
- **Client**：通过 HTTP 提交非流式命令/查询，通过 SSE 消费 Server 事件的外部调用方。

### Phase 0 会话边界

- **Conversation（对话）**是未来用户级的连续交互容器，可包含多个 Run；一个 Run 最多属于一个 Conversation；
- Phase 0 不实现 Conversation，不暴露 `conversationId`，也不提供 Conversation endpoint；
- 每次 `POST /runs` 创建一个独立 Run；不同 Run 不共享 transcript 或 Context；
- Conversation 未来若需要连续 Context，必须通过显式 Context 选择/快照实现，不默认自动继承前序 Run；
- `GET /runs/{id}/history` 永远只返回一个 Run 的 Canonical Events；未来 Conversation history 使用独立资源和 endpoint；
- Demo CLI 一次只创建一个 Run，terminal 后退出，不提供 REPL 或多 Run 导航；
- `session`、`会话` 不是 Lens 的规范领域词；它们可能指模型上下文或通信状态，不能替代 Conversation。

Phase 0 采用 **HTTP 命令/查询 + SSE server-to-client 事件流**，不采用 WebSocket。客户端不在事件流内发送双向消息；取消通过独立 HTTP 命令完成。transport 决策见 [ADR 0007](../adr/0007-local-http-control-api.md)。

```text
Client
  ├── HTTP: create / status / history / cancel
  └── SSE: replay + live events
          │
          ▼
Express 5 HTTP/SSE adapter
          │
          ▼
Run manager ─── InMemoryEventStore
          │
          ▼
Harness
  ├── transcript
  ├── ModelPort
  └── ToolRegistry ─── deterministic tool / fake tools
```

Phase 0 Demo CLI 是 Client 的薄封装：它在同一进程启动 loopback Server，再通过真实 HTTP + SSE 访问 Server；CLI 不直接调用 Harness。

边界规则：

- Harness 不依赖 Express、HTTP、SSE 或 provider SDK；
- ModelPort 不保存 session，Harness 持有完整 transcript；
- ToolRegistry 只在 Server 初始化时注入；
- SSE 与 HTTP history 读取同一份 Canonical Event；
- Server 默认只绑定 loopback；
- Server 只允许一个 active Run，已完成 Run 仍可查询和回放。

## 4. Harness 行为

正常路径：

```text
start
  → run.started
  → ModelPort.complete(transcript)
  → model.turn
  → 无 toolCall？──是──→ run.completed
  → 有一个 toolCall
  → tool.call
  → 校验并执行
  → tool.result
  → 将结果写入 transcript
  → 下一轮 ModelPort.complete
```

可恢复错误：

| 场景 | 事件 | code | Model transcript | 后续行为 |
|------|------|------|------------------|----------|
| 未知工具 | `harness.error` | `TOOL_NOT_FOUND` | `harness_feedback` | 下一轮模型 |
| 参数不符合 schema | `harness.error` | `TOOL_ARGUMENTS_INVALID` | `harness_feedback` | 下一轮模型 |
| 模型结果无法标准化 | `harness.error` | `MODEL_RESPONSE_INVALID` | `harness_feedback` | 下一轮模型 |
| 工具抛异常 | `tool.result(ok:false)` | `TOOL_EXECUTION_FAILED` | 失败的 tool result | 下一轮模型 |
| 工具结果不可序列化 | `tool.result(ok:false)` | `TOOL_RESULT_NOT_SERIALIZABLE` | 失败的 tool result | 下一轮模型 |

`HarnessErrorCode` 完整枚举（含致命）：`TOOL_NOT_FOUND` | `TOOL_ARGUMENTS_INVALID` | `MODEL_RESPONSE_INVALID` | `MODEL_UNAVAILABLE` | `TOOL_EXECUTION_FAILED` | `TOOL_RESULT_NOT_SERIALIZABLE` | `INTERNAL_ERROR`。

模型解析错误反馈包含错误码、可读原因、期望结构和有界/净化后的摘要；不把完整无界原始响应重新放回 transcript。

致命错误与取消：

- `MODEL_UNAVAILABLE`：发 `harness.error`，随后发 `run.failed`，不再请求模型；
- `INTERNAL_ERROR` 或状态不变量破坏：发 `harness.error`，随后发 `run.failed`；
- HTTP cancel 设置 cancellation state，触发 `AbortSignal`，在协作式边界发 `run.cancelled`；
- SSE 断开只代表客户端退订，不取消 Run；
- 每个 accepted Run 恰好产生一个 terminal event；
- Phase 0 不提供无限循环保护，持续产生调用时由客户端 cancel 结束 Run。

## 5. 内部接口

```ts
type ModelResult =
  | {
      kind: "turn";
      content: string;
      toolCall?: ToolCall;
    }
  | {
      kind: "invalid";
      code: "MODEL_RESPONSE_INVALID";
      reason: string;
      excerpt?: string;
    }
  | {
      kind: "unavailable";
      code: "MODEL_UNAVAILABLE";
      reason: string;
    };

interface ModelPort {
  complete(
    transcript: readonly TranscriptEntry[],
    signal: AbortSignal,
  ): Promise<ModelResult>;
}

interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Draft07Schema;
  execute(
    args: unknown,
    context: { runId: string; signal: AbortSignal },
  ): Promise<JsonValue>;
}

interface RunController {
  readonly runId: string;
  readonly task: string;
  readonly status: RunStatus;
  readonly events: AsyncIterable<CanonicalEvent>;
  cancel(): void;
}

interface EventStore {
  createRun(runId: string): void;
  hasRun(runId: string): boolean;
  append(runId: string, event: UnsequencedEvent): CanonicalEvent;
  history(runId: string): readonly CanonicalEvent[];
  subscribe(runId: string, afterSeq?: number): AsyncIterable<CanonicalEvent>;
}
```

约束：

- 单个模型响应最多一个 `toolCall`；多个调用视为 `MODEL_RESPONSE_INVALID`，不执行任何调用；
- `toolCall.arguments` 先通过 Ajv Draft-07 schema 校验，再进入工具；
- 工具执行器可异步返回 JSON-compatible value；异常和不可序列化结果由 Harness 捕获；
- 不设默认 timeout，但工具上下文保留 `AbortSignal`；
- fake model 必须能脚本化返回成功、invalid、unavailable 和错误恢复后的下一轮结果。

## 6. HTTP/SSE 协议

所有事件使用 Phase 0 的精简 JSON envelope。它不是全局 Event model 的最终 envelope；全局 `eventId`、`occurredAt`、actor 以及 Project/Task/Thread/Agent 关联字段在后续纵切中补齐，不在本阶段伪造默认值。

```ts
interface EventEnvelope {
  protocolVersion: "0.1";
  runId: string; // server-generated UUIDv7
  seq: number; // per-run, starts at 1
  type:
    | "run.started"
    | "model.turn"
    | "tool.call"
    | "tool.result"
    | "harness.error"
    | "run.completed"
    | "run.cancelled"
    | "run.failed";
  payload: unknown;
}
```

`harness.error` with `recoverable=true` 且 `code ∈ {TOOL_NOT_FOUND, TOOL_ARGUMENTS_INVALID}` 是 `tool.call` 的失败终止符（不产生配对 `tool.result`）；详见 [event-model §4](../event-model.md)。

## 6.1 Phase 0 与全局 Event model

Phase 0 的 envelope 只保证本阶段 Run-scoped 客户端和 EventStore 的稳定回放。未来接入 Project、Task、Thread、Agent 和 SQLite event log 时，通过版本化迁移或 adapter 映射到全局 envelope；不得把 Phase 0 的缺失字段解释为全局对象已经存在。

SSE 使用标准 `id`、`event`、`data` 字段：

- `id = seq`；
- `event = type`；
- `data = JSON-encoded EventEnvelope`；
- `Last-Event-ID` 必须是非负整数，否则返回结构化 `400`；
- terminal 事件发送完成后关闭 SSE；
- 已结束 Run 回放全部历史后立即关闭。

Endpoint：

| Method | Path | 成功 | 失败 |
|--------|------|------|------|
| `POST` | `/runs` | `202`，返回 `runId` 和相关 URL | 非法 JSON/task：`400`；超限：`413`；已有 active Run：`409` |
| `GET` | `/runs/{id}` | `200`，返回状态 | 不存在：`404` |
| `GET` | `/runs/{id}/events` | `200 text/event-stream` | 不存在/非法 cursor：`404/400` |
| `GET` | `/runs/{id}/history` | `200`，返回 Canonical Event 列表 | 不存在：`404` |
| `POST` | `/runs/{id}/cancel` | `202`，请求协作式取消 | 不存在：`404`；已终止：`409` |

`POST /runs` 只接受非空 `task: string`，请求体 JSON 上限为 `64 KiB`；客户端不能提交 `runId`、工具实现、模型 session 或 provider message array。

`history` 是 Run-scoped 查询：它只读取指定 `runId` 的事件，不聚合其他 Run，也不代表 Conversation history。

所有非成功 HTTP 响应使用：

```json
{ "error": { "code": "ERROR_CODE", "message": "safe explanation" } }
```

不得返回 stack、完整原始请求体或内部异常详情。

## 7. Express 适配层

- 使用 Express 5 路由和依赖注入的 app factory；Harness 不接触 Express 类型；
- 使用 `express.json({ limit: "64kb" })`；JSON 解析、task 校验和请求体超限分别映射为稳定错误；
- 使用最后注册的自定义 error middleware，统一处理 `400/404/409/413/500`；
- Express 5 async handler 的 rejected Promise 进入该 error middleware，不使用 `express-async-errors`；
- SSE 不引入第三方 middleware，直接设置 response headers、写入标准 SSE frame 并清理订阅；
- SSE 已发送 headers 后不再尝试改写 HTTP 错误状态；
- 不加入 CORS、认证、远程 host 或正式部署中间件；
- 测试通过 `app.listen(0, "127.0.0.1")` 建立真实 TCP 连接，并在测试结束关闭 server。

## 8. Demo CLI

Demo CLI 的命令形状：

```bash
pnpm demo -- "task"
pnpm demo --verbose "task"
pnpm --silent demo -- --json "task"
```

- 有 positional task 时直接使用；没有时从 stdin 读取一行 task；只读取一次，不进入 REPL；
- 需要把 stdout 作为机器输入时使用 `pnpm --silent`，避免 pnpm 自身的 script 日志污染 NDJSON；
- `--help` 只显示帮助，不启动 Server；未知参数、多余 task 或空 task 写入 stderr 并以 `1` 退出；
- CLI 启动 `createPhase0Server()`，监听 `127.0.0.1:0`，再通过 HTTP 创建 Run 和通过 SSE 消费事件；
- 默认输出纯文本时间线，每行包含 `seq`、事件类型和有界核心 payload；`--json` 输出每个 Canonical Event 一行的 NDJSON；
- `--verbose` 只向 stderr 输出 Server 地址、连接和关闭信息；stdout 保持可重定向/可解析；
- 测试用 `ScriptedFakeModel`（通用脚本化，可注入 turn/invalid/unavailable 序列）；Demo CLI 用 `createDemoModel()`（基于 `ScriptedFakeModel` 的固定 2-step `echo` 脚本：工具参数取自用户 task，工具结果返回后正常完成）；
- 第一次 Ctrl-C 通过 HTTP cancel，继续消费到 `run.cancelled` 后以 `130` 退出；第二次 Ctrl-C 才强制退出；
- 正常完成退出码为 `0`，Run failed 或 CLI/HTTP 错误退出码为 `1`；
- 不引入 commander、yargs、SSE client 等额外依赖，使用 Node 内置参数、stdin 和 signal API。

## 9. 实施拆分

1. **文档与工具链**：本计划 v5、索引、stack、package metadata 和 `pnpm demo` script；文档先独立提交 review。
2. **Contracts 与 fake components**：类型契约、错误码、transcript、fake model、`echo` tool、Ajv 校验。
3. **Harness 与 EventStore**：Run 状态机、错误反馈、单 active Run、内存历史、协作式 cancel。
4. **Express adapter**：五个 endpoint、JSON 错误 middleware、SSE replay/live、`Last-Event-ID`。
5. **Demo CLI**：CLI 参数、HTTP/SSE client、事件 renderer、signal/cancel、退出码和 demo model。
6. **验证与 review**：Harness/HTTP 测试、CLI 进程级集成测试、DoD 对照、AI 预审和真人 review。

## 10. 验收清单

功能 DoD 已通过自动化验证；最后一项安全关键路径 review 是发布闭环的阻塞门。收尾证据见 [Phase 0 retro](../retro/phase-0-harness_v1.md)。

- [x] fake model 无工具调用可完成 Run；
- [x] echo 工具成功闭环通过；
- [x] 未知工具、参数错误和模型 invalid 能反馈并继续；
- [x] 工具异常/不可序列化结果形成失败 tool result 并继续；
- [x] model unavailable 和内部故障形成唯一 failed terminal；
- [x] cancel 形成唯一 cancelled terminal；
- [x] Express HTTP endpoint 返回稳定状态和错误 JSON；
- [x] 非法 JSON、空 task、64 KiB 超限均有测试；
- [x] SSE 能回放、续订、按 seq 排序并在 terminal 后关闭；
- [x] history 与 SSE 使用同一 canonical events；
- [x] 文档明确 Conversation 是未来概念，Phase 0 API 完全 run-scoped；
- [x] SSE 断开不会取消 Run；
- [x] `pnpm demo -- "task"` 能展示完整 echo happy path 并以 `0` 退出；
- [x] 无 task 时 stdin fallback 只读取一行；
- [x] `--json` 输出可逐行解析的 NDJSON，`--verbose` 不污染 stdout；
- [x] Ctrl-C 能调用 HTTP cancel，并以 `130` 结束；
- [x] CLI 进程级测试覆盖 stdout、stderr、退出码和 Server 生命周期；
- [x] `pnpm typecheck`、`pnpm build`、`pnpm test` 全绿；
- [x] 当前平台测试通过，未引入平台特定 API；
- [ ] 输入校验和工具 dispatch 经 AI 预审与两位真人 review。

## 11. Phase 0 未决事项

详细记录见 [OPEN-DECISIONS](../OPEN-DECISIONS.md)：

- 无限循环保护与最大轮次；
- 多工具调用的顺序/并行策略；
- 真实模型与 provider adapter；
- 工具 timeout、强制终止和资源隔离；
- EventStore 持久化、重启恢复和 retention；
- 远程暴露、认证和 CORS；
- 是否需要双向 transport；
- 产品级运行时和工具链的最终固化。
- Conversation API 与跨 Run 的显式 Context 选择/快照机制。

Phase 0 的决定只约束本阶段；触发条件出现后必须重新评估，不得把当前占位方案默认为最终产品架构。
