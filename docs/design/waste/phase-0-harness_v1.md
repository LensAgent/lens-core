# Phase 0 · Harness 基础闭环

> 状态：Phase 0 设计已定，仅适用于本阶段
>
> 对应流程：全局边界 + 分阶段设计
>
> 本文是 Phase 0 的唯一计划源。实现前先让其他成员仅凭本文理解目标、边界、接口、协议、测试和未决事项。

## 1. 目标

Phase 0 实现一个最小的 server-side **Harness**，证明 Lens 可以驱动一次模型–工具协作闭环：

1. 模型产生工具调用时，Harness 校验并调用已注册工具；
2. 工具结果回到模型，循环继续；
3. 模型不再产生工具调用时，本次 Run 正常完成；
4. 工具失败、工具调用非法、模型响应无效时，错误以模型可理解的形式反馈，并尽可能继续；
5. 客户端可以通过 HTTP 创建/查询/取消 Run，通过 SSE 观察并回放完整事件；
6. 所有行为都能用 fake model、deterministic tool 和自动化测试稳定复现。

Phase 0 验证的是“循环编排 + 错误恢复 + C-S 事件闭环”，不是完整 Lens 产品。

## 2. 范围

### 2.1 做

- Harness 循环核心；
- 无状态 typed `ModelPort`；
- server 启动时注入的静态 `ToolRegistry`；
- 一个无副作用 deterministic tool（`echo`）；
- Draft-07 JSON Schema 参数校验；
- 类型化错误反馈与事件记录；
- 单 server 单 active Run；
- 进程内 EventStore、SSE 回放和 HTTP history；
- 协作式取消；
- Node.js LTS + pnpm + ESM + TypeScript + Vitest 测试基线；
- loopback HTTP server 和真实 ephemeral TCP 集成测试。

### 2.2 不做

- 真实模型 provider 或 provider-specific raw response parser；
- 文件、进程、网络等有副作用工具；
- 客户端动态上传工具或执行逻辑；
- Context 收集、编辑、token 计算和丢弃原因；
- 人工审批、暂停/恢复和执行前确认；
- 一次响应多个工具调用的顺序/并行执行；
- 最大轮次、重复错误熔断、工具 timeout 或强制终止；
- EventStore 持久化、重启恢复、retention/eviction；
- 多 Run 并发和队列；
- CLI、远程 host、认证、CORS 和正式部署。

## 3. 术语与边界

- **Harness**：驱动一次模型–工具协作循环的 lens-core 核心；不等同于 HTTP server。
- **Run**：一次从任务输入开始，到 `completed`、`cancelled` 或 `failed` 结束的执行尝试。
- **Canonical Event**：描述 Run 生命周期或中间结果、可以按顺序回放的统一事件记录。
- **Server**：承载 Harness、ModelPort、ToolRegistry 和 EventStore，并向客户端提供 HTTP/SSE 的进程边界。
- **Client**：通过 HTTP 提交非流式命令/查询，并通过 SSE 消费 Server 事件的外部调用方。

Phase 0 的 transport 采用 **HTTP 命令/查询 + SSE 事件流**，不采用 WebSocket。客户端不需要在事件流内发送双向消息；取消通过独立 HTTP 命令完成。

## 4. 结构

```text
Client
  ├── HTTP: create / status / history / cancel
  └── SSE: replay + live events
          │
          ▼
Node HTTP/SSE adapter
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

边界规则：

- Harness 不依赖 HTTP、SSE、Node `http` 或 provider SDK；
- ModelPort 不保存 session，Harness 持有完整 transcript；
- ToolRegistry 只在 Server 初始化时注入；
- SSE 和 HTTP history 读取同一份 Canonical Event；
- Phase 0 Server 默认只绑定 loopback；
- Server 只允许一个 active Run，已完成 Run 仍可查询和回放。

## 5. Harness 状态机

### 5.1 正常路径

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

### 5.2 可恢复错误

| 场景 | 客户端事件 | Model transcript | 后续行为 |
|------|------------|------------------|----------|
| 未知工具 | `harness.error(TOOL_NOT_FOUND)` | `harness_feedback` | 下一轮模型 |
| 参数不符合 schema | `harness.error(TOOL_ARGUMENTS_INVALID)` | `harness_feedback` | 下一轮模型 |
| 模型结果无法标准化 | `harness.error(MODEL_RESPONSE_INVALID)` | `harness_feedback` | 下一轮模型 |
| 工具抛异常 | `tool.result(ok:false)` | 失败的 tool result | 下一轮模型 |
| 工具结果不可序列化 | `tool.result(ok:false)` | 失败的 tool result | 下一轮模型 |

模型解析错误反馈包含：错误码、可读原因、期望结构和有界/净化后的摘要；不把完整无界原始响应重新放回 transcript。

### 5.3 致命错误与取消

- `MODEL_UNAVAILABLE`：发 `harness.error`，随后发 `run.failed`；不再请求模型；
- `INTERNAL_ERROR` 或状态不变量破坏：发 `harness.error`，随后发 `run.failed`；不把内部 bug 伪装成模型错误；
- HTTP cancel：设置 cancellation state，触发 `AbortSignal`，在协作式边界发 `run.cancelled`；
- SSE 断开只代表客户端退订，不取消 Run；
- 每个 accepted Run 恰好产生一个 terminal event；重复 cancel 或晚到结果不能产生第二个 terminal；
- Phase 0 不提供无限循环保护。模型持续产生调用时，客户端可以通过 cancel 结束 Run。

## 6. 内部接口

以下是实现必须遵守的最小类型契约，具体文件组织不改变这些边界。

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
  readonly events: AsyncIterable<CanonicalEvent>;
  cancel(): void;
}

interface EventStore {
  append(runId: string, event: UnsequencedEvent): CanonicalEvent;
  history(runId: string): readonly CanonicalEvent[];
  subscribe(runId: string, afterSeq?: number): AsyncIterable<CanonicalEvent>;
}
```

约束：

- 单个模型响应最多一个 `toolCall`；多个调用视为 `MODEL_RESPONSE_INVALID`，不执行任何调用；
- `toolCall.arguments` 先通过 Ajv Draft-07 schema 校验，再进入工具；
- 工具执行器可异步返回 JSON-compatible value；异常由 Harness 捕获；
- 不设默认 timeout，但工具上下文保留 `AbortSignal`；
- ModelPort 只返回 typed result，Phase 0 不接触 provider raw response；
- fake model 必须能脚本化返回成功、invalid、unavailable 和错误恢复后的下一轮结果。

## 7. HTTP/SSE 协议

### 7.1 Envelope

所有事件使用统一 JSON envelope：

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

SSE 使用标准 `id`、`event`、`data` 字段：

- `id` = `seq`；
- `event` = `type`；
- `data` = JSON-encoded `EventEnvelope`；
- 客户端通过 `Last-Event-ID` 请求缺失事件后的回放；
- terminal 事件发送完成后关闭 SSE；
- 已结束 Run 的 SSE 请求回放全部历史后立即关闭。

### 7.2 Endpoints

| Method | Path | 成功 | 失败 |
|--------|------|------|------|
| `POST` | `/runs` | `202`，返回 `runId` 和相关 URL | 非法 JSON/task：`400`；已有 active Run：`409` |
| `GET` | `/runs/{id}` | `200`，返回状态 | 不存在：`404` |
| `GET` | `/runs/{id}/events` | `200 text/event-stream` | 不存在/非法 cursor：`404/400` |
| `GET` | `/runs/{id}/history` | `200`，返回 Canonical Event 列表 | 不存在：`404` |
| `POST` | `/runs/{id}/cancel` | `202`，请求协作式取消 | 不存在：`404`；已终止：`409` |

`POST /runs` 只接受非空 `task: string`；客户端不能提交 `runId`、工具实现、模型 session 或 provider message array。

## 8. 实施拆分

每个准备合入 `dev` 的任务控制在一个工作日以内：

1. **文档与工具链基线**：本计划、术语、ADR、OPEN-DECISIONS、`package.json`、`tsconfig`、Vitest、ESM、pnpm scripts。
2. **Harness contracts 与 unit tests**：ModelPort、ToolDefinition、错误码、transcript、fake model、deterministic echo tool。
3. **Harness 与 EventStore**：RunController、状态机、单 active Run、内存历史、协作式 cancel。
4. **HTTP/SSE adapter**：Node 原生 `http`、五个 endpoint、SSE replay、Last-Event-ID、HTTP 错误映射。
5. **协议集成测试与同步**：真实 ephemeral TCP、最小 SSE client、DoD 对照、AI 预审和真人 review。

## 9. 验收清单

- [ ] 设计文档与 CONTEXT、ADR、OPEN-DECISIONS、stack/index 互相链接；
- [ ] fake model 无工具调用可完成 Run；
- [ ] echo 工具成功闭环通过；
- [ ] 未知工具和参数错误能反馈模型并继续；
- [ ] 工具异常/不可序列化结果形成失败 tool result 并继续；
- [ ] model invalid 能反馈模型并继续；
- [ ] model unavailable 和内部故障形成唯一 failed terminal；
- [ ] cancel 形成唯一 cancelled terminal；
- [ ] SSE 能回放、续订、按 seq 排序并在 terminal 后关闭；
- [ ] history 与 SSE 使用同一 canonical events；
- [ ] active Run 冲突、未知 Run、非法请求均有稳定 HTTP 状态；
- [ ] `pnpm typecheck`、`pnpm build`、`pnpm test` 全绿；
- [ ] 当前平台测试通过，未引入平台特定 API；
- [ ] 输入校验和工具 dispatch 经 AI 预审与两位真人 review。

## 10. Phase 0 未决事项

详细记录见 [OPEN-DECISIONS](../OPEN-DECISIONS.md)：

- 无限循环保护与最大轮次；
- 多工具调用的顺序/并行策略；
- 真实模型与 provider adapter；
- 工具 timeout、强制终止和资源隔离；
- EventStore 持久化、重启恢复和 retention；
- 远程暴露、认证和 CORS；
- 是否需要双向 transport；
- 产品级运行时和工具链的最终固化。

Phase 0 accepted 的决定只约束本阶段；触发条件出现后必须重新评估，不得把当前占位方案默认为最终产品架构。
