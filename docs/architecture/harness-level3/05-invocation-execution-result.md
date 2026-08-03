# 05 调用、执行和 Result

本册说明 Capability Call 从整理输入格式到交付 Result 的完整过程。Call 是用户或 Agent 对 Capability 的一次执行请求，Result 是该请求的输出记录。先读组件和 Definition。再按摘要值、Access、Policy/Review、执行、凭据、Capture Guard、PreparedResult 和 Include 的顺序阅读。阅读时应重点比较 `source=user` 和 `source=llm` 的处理差异。

#### 由模型输出创建的 Call 如何执行

```mermaid
flowchart LR
    INPUT["Call input"] --> NORMALIZE["ArgumentNormalizer"]
    NORMALIZE --> CLASSIFY["AccessClassifier"]
    CLASSIFY --> GATE["Policy / Review / Approval"]
    GATE --> EXEC["Execution Runtime"]
    EXEC --> CAPTURE["CaptureGuard"]
    CAPTURE --> PREP["PreparedResult"]
```

该图只表示由模型输出创建的 LLM-owned Call 如何通过安全检查。Direct Call 从 Invocation 进入 Execution，但仍必须通过 Definition、Schema、目标和 Runtime 配置校验。Direct Result 默认只交付给用户。系统只在 Include 时执行 Context 后处理。

## 1. 组件

| 组件 | 责任 |
|---|---|
| `CapabilityResolver` | 按冻结版本读取 Definition 和 Schema |
| `ArgumentNormalizer` | 规范化参数并计算稳定编码 |
| `TargetResolver` | 解析文件、网络、进程和 Resource 目标 |
| `AccessClassifier` | 计算 `required_access` 和确定性规则结果 |
| `PolicyEngine` | 合并 Approval mode 和规则结果 |
| `ReviewGateway` | 构造待复核请求，并按顺序尝试获准的 Provider |
| `CallCoordinator` | 创建 Call、执行前检查、开始执行、完成、取消和处理 late Result |
| `AdapterRegistry` | 只注册内置 Adapter 工厂和 Worker Adapter |
| `WorkerSupervisor` | 创建受限子进程并执行协议 |
| `CredentialBroker` | 校验凭据允许的目标，并为单次请求附加凭据 |
| `CaptureGuard` | 限制输出、检测类型，并对注入凭据脱敏 |
| `ResultProcessor` | 生成 PreparedResult 和 Artifact |

## 2. Capability Definition

```ts
export interface CapabilityDefinition {
  readonly capabilityRevisionId: ResourceRevisionId
  readonly name: string
  readonly kind: 'command' | 'function' | 'tool' | 'mcp' | 'skill' | 'lsp'
  readonly allowedSources: readonly ('user' | 'llm')[]
  readonly inputSchema: TSchema
  readonly outputSchema: TSchema
  readonly minimumAccess: AccessLevel
  readonly classifierRevisionId: ResourceRevisionId
  readonly approvalMode: 'auto-approve' | 'auto-review' | 'ask' | 'deny'
  readonly policyRevisionId: ResourceRevisionId
  readonly runtimeProfileRevisionId: ResourceRevisionId
  readonly postprocessProfileRevisionId: ResourceRevisionId
  readonly sideEffect: 'none' | 'local' | 'external' | 'unknown'
  readonly idempotency: 'idempotent' | 'keyed' | 'non_idempotent'
  readonly adapter: AdapterDescriptor
}
```

Registry 必须先验证 Resource Schema，再生成 Definition。Execution Runtime 不得接受未经 Registry 激活的内联 Definition。

## 3. 统一输入格式并计算摘要

机器 JSON 使用符合 RFC 8785 规则的稳定编码。系统把文件路径转换为绝对规范形式，但摘要仍包含原始 selector。URL 的 scheme 和 host 使用小写，默认端口会被移除。系统保留会影响请求含义的 path、query 和 fragment。

Direct Call 使用两个摘要值：

```ts
export interface DirectDigests {
  readonly preResolutionRequestDigest: string
  readonly stableInputDigest?: string
  readonly resolvedTargetDigest?: string
}
```

`preResolutionRequestDigest` 覆盖原始 Capability selector、原始参数、请求目标和 `session_id|null`。

`stableInputDigest` 覆盖冻结的 Definition 版本、规范化参数、规范化的原始目标、首次冻结的目标摘要、来源 Session 和安全相关请求选项。重放时，系统可以重算原始目标部分，但不得重新解析实际目标。

重放按以下顺序处理：

1. 按 `(authenticated_client_id, client_request_id)` 读取原 Call。
2. 原 Call 解析成功时，只使用原 Definition 重算稳定摘要。
3. 原 Call 预解析失败时，只比较解析前摘要。
4. 摘要匹配时返回原 Call 和 Result。
5. 摘要不匹配时返回 `DIRECT_REQUEST_KEY_CONFLICT`。

重放不得读取当前 Active Definition，也不得重新解析目标或再次派发。

## 4. Access 分类

AccessClassifier 输入 Definition、规范化参数、已解析目标、凭据需求和 Runtime 配置。

```ts
export interface Classification {
  readonly requiredAccess: 'Read Only' | 'Workspace' | 'External' | 'Full Access'
  readonly ruleDecision: 'allowed' | 'needs_review' | 'ask' | 'denied'
  readonly matchedRules: readonly RuleMatch[]
  readonly taintDependencies: readonly TaintRef[]
  readonly digest: string
}
```

如果系统无法解析最终文件、网络目的地、凭据允许的目标或副作用，`ruleDecision` 必须为 `ask`。Review 或用户设置的较低权限不得覆盖硬拒绝规则。

Direct Call 不经过 LLM Policy、Review 和 Approval。它仍必须校验 Definition、Schema、目标、Runtime 配置和最终访问对象。

## 5. Policy 和执行前检查

默认 Approval mode 为 `auto-review`。

| 规则结果 | auto-approve | auto-review | ask | deny |
|---|---|---|---|---|
| `allowed` | `READY` | `READY` | `WAITING_USER` | `DENIED` |
| `needs_review` | `WAITING_USER` | `PENDING_REVIEW` | `WAITING_USER` | `DENIED` |
| `ask` | `WAITING_USER` | `WAITING_USER` | `WAITING_USER` | `DENIED` |
| `denied` | `DENIED` | `DENIED` | `DENIED` | `DENIED` |

进入 `WAITING_USER` 时，Call 必须从冻结 Policy snapshot 保存 `approval_expires_at`。

## 6. 使用独立模型复核请求

Review Gateway 构造不可变的待复核请求：

```ts
export interface ReviewEnvelope {
  readonly callId: CallId
  readonly capabilityRevisionId: ResourceRevisionId
  readonly normalizedArgumentSummary: ContentRef
  readonly requestedTarget: TargetSummary
  readonly resolvedTarget: TargetSummary
  readonly requiredAccess: AccessLevel
  readonly runtimeLimits: RuntimeLimitSummary
  readonly matchedRules: readonly RuleMatch[]
  readonly taint: readonly TaintRef[]
  readonly provenance: readonly ProvenanceRef[]
  readonly digest: string
}
```

自由文本只能放入明确限制类型和大小的数据字段。系统默认不得发送完整 Agent Session。

每次尝试 Review Provider 时执行以下检查：

1. 读取 Call 冻结的 `review_route`。
2. 检查 Provider 是否获准处理待复核请求中的数据。
3. 检查凭据是否允许用于该 Provider。
4. 未获准时，在发送任何字节前跳过该 Provider。
5. 发送待复核请求，并只接受 `allowed` 或 `denied`。
6. 超时、限流、Provider 错误、Schema 错误或非法输出时尝试下一项。

如果所有 Provider 都失败，Call 进入 `WAITING_USER`。Review Gateway 不得采用 Agent 提供的判定建议。

`allowed` 返回后，PolicyEngine 必须重新执行确定性分类。如果摘要值变化、判断依赖受不可信内容影响的数据，或信息不足，Call 进入 `WAITING_USER`。如果硬规则拒绝，Call 进入 `DENIED`。

## 7. Call 状态

```ts
export type CallStatus =
  | 'PENDING_REVIEW'
  | 'WAITING_USER'
  | 'READY'
  | 'EXECUTING'
  | 'SUCCEEDED'
  | 'FAILED'
  | 'DENIED'
  | 'EXPIRED'
  | 'CANCELLED'
  | 'INTERRUPTED'
```

终态不可逆。异步回调必须携带预期状态和版本号。如果 CAS 失败，系统把结果交给 late Result 处理流程。

LLM-owned Call 正常结束时，必须在同一事务中生成 Result 和 PreparedResult，并调用 Finalizer。Cancel、Fail 和 Recovery 不得调用 Finalizer。

## 8. StartCallExecution

派发前必须重新验证：

- Call 为 `READY`，版本号匹配。
- Definition 版本和 `call_config_snapshot_id` 存在。
- 规范化参数摘要未变。
- 已解析目标的摘要未变。
- Call 未取消或到期。
- LLM-owned Call 仍属于当前 `WAITING` Run 和 `WAITING_CALLS` Step。
- Run 的 `scheduling_state` 为 `ACTIVE`。
- Subagent Run 已有槽或可以取得槽。

如果待复核请求发生变化或新增内容受到不可信输入影响，Call 进入 `WAITING_USER`。如果硬规则拒绝，Call 进入 `DENIED`。如果 Definition、目标、凭据或运行资源不可用，Call 进入 `FAILED`。

`DENIED` 和 `FAILED` 分支必须生成安全 Result。LLM-owned Call 还必须生成 PreparedResult，并运行 Finalizer。

全部检查通过后，Store 使用 CAS 提交 `READY -> EXECUTING`。只有赢得 CAS 的执行者可以调用 Adapter。

## 9. Adapter

```ts
export interface CapabilityAdapter {
  execute(input: AdapterInput, signal: AbortSignal): Promise<AdapterOutput>
}
```

只有编译进 Server 且列入内置允许列表的低风险 Adapter 可以在进程内执行。Capability 配置不得改变该允许列表。

Shell、Skill、用户插件和不可信代码必须使用 Worker Adapter。Remote MCP 和 LSP 使用专用网络 Adapter，但仍必须遵守相同的 Runtime 配置。

## 10. Worker 协议

Server 为每个 Worker 生成一次性 `worker_session_id`。协议使用专用控制 pipe，并传输带长度前缀的 UTF-8 JSON 帧。系统必须把 stdout 和 stderr 作为不可信受限日志处理。

每个发布包只包含一个应用可执行文件 `lens.exe`。Sandbox Host 使用同一包内的 `lens.exe --internal-worker` 启动 Worker 模式。Worker 模式必须取得继承的控制 pipe 和有效的 `worker_session_id`。如果缺少任一条件，进程必须立即退出。

```ts
export type WorkerRequest = {
  readonly protocolVersion: 1
  readonly workerSessionId: string
  readonly callId: string
  readonly capabilityRevisionId: string
  readonly args: unknown
  readonly limits: WorkerLimits
}

export type WorkerResponse =
  | { readonly kind: 'result'; readonly output: unknown }
  | { readonly kind: 'artifact'; readonly descriptor: ArtifactDescriptor }
  | { readonly kind: 'error'; readonly error: SafeWorkerError }
```

协议限制：

- 单帧默认上限 1 MiB。
- 总输出默认上限由 Runtime 配置指定。
- Artifact 通过预分配的临时目录返回，不内联大文件。
- 控制 pipe 出现非协议字节时，Call 失败。
- stdout 和 stderr 按大小和速率截断。
- 超时后先发送终止信号，再按宽限期强制结束。
- Worker 不得连接 SQLite、Content Store 根目录或 OS keystore。

Worker 是 OS 进程，不是 Worker Thread。Server 只能启动同一发布包中的 Worker 模式。一个进程生命周期内不得切换运行时。共享 Execution Module 不得检测运行时，也不得改变协议。Windows v1 使用 `lens-sandbox-host` 创建 Restricted Token、Job Object 和 AppContainer。平台 Adapter 必须限制工作目录、文件、网络、子进程、CPU、内存和打开句柄。

Worker 默认不得访问网络。需要网络的 Capability 应优先由 Server 的受控 Adapter 代发。后续平台只有实现同一 Sandbox Port 并通过安全测试后，才能声明支持。

## 11. 执行前再次检查最终目标

预解析不得替代执行时检查。

文件操作必须：

1. 规范化路径。
2. 打开最终对象或父目录句柄。
3. 拒绝指向允许目录之外的符号链接和 reparse point。
4. 在句柄上执行操作。
5. 验证结果仍在 Runtime 配置允许的范围内。

网络操作必须：

1. 规范化 URL。
2. 解析 DNS。
3. 拒绝未获准的 IP 范围。
4. 每次重定向后重新判断 Access 等级。
5. 在连接建立后核对实际 remote address。
6. 校验 TLS hostname 和证书。

如果目的地发生变化，系统不得沿用原批准结果。

## 12. Credential Broker

Credential Broker 位于 Worker 外。它接收凭据引用、规范化操作、最终目的地和凭据允许的目标。

Broker 只允许以下两种模式：

- Server 代发网络请求，并在单次请求上增加认证。
- Server 对单次请求生成签名，并直接发送签名后的请求。

凭据不得写入 Worker 输入、环境变量、普通日志、Result、Artifact 或 Context。请求完成后，Broker 必须丢弃临时 Header 和签名材料。

如果 Capability 必须把原始 secret 交给 Worker，该 Capability 必须声明 `direct_secret_delivery`。该调用固定为 `Full Access`。每个 LLM Call 都必须进入 `WAITING_USER`。auto-review 不得批准。

用户决定响应必须包含 `raw_secret_exposure_ack=true`。该字段只确认当前精确 Call，不得持久化为通用许可。

## 13. Capture Guard

所有 Adapter 输出先进入 Capture Guard：

1. 限制总字节数和 Artifact 数量。
2. 检测媒体类型，不信任声明类型。
3. 扫描 Harness 注入的 secret 和派生编码。
4. 规范化错误结构。
5. 保存 Raw Result Content。

Capture Guard 必须测试直接读取、Base64、分片、哈希、Artifact 和通过允许连接发送数据。它只执行最后一道内容检查，不得替代 Credential Broker 和 Sandbox。

## 14. PreparedResult

`prepare_for_context` 使用冻结的 Postprocess 配置执行：

1. 解析正文、结构化数据和 Artifact。
2. 校验类型和大小。
3. 执行隐私、有害内容和 secret 过滤。
4. 按 Result 属性选择性压缩。
5. 执行最终扫描。
6. 保存内容来源记录、信任等级和 PreparedResult。

复用键固定为 `result_id + postprocess_profile_revision_id + pipeline_version`。目标 Session 和 Context 预算不进入复用键。

如果后处理失败，系统必须创建不含 Raw 正文的安全 PreparedResult。系统不得把 Raw Result 直接放入 Context。

## 15. Direct Result 与 Include

Direct Call 无论成功或失败，都只向客户端交付 Raw Result 或安全错误。系统不得提前创建 PreparedResult。

Include 请求只能提交 `result_id`、目标 `session_id` 和预期 Context 版本号。Server 从数据库读取 Raw Result，不接受客户端重新提交正文。

系统只能把 Result 加入创建 Direct Call 时绑定的来源 Session。没有来源 Session 的 Result 不得 Include。

每次合法 Include 都必须追加 ContextEntry。重复 Include 复用 PreparedResult 和 Content，但仍会新增 ContextEntry。

## 16. Artifact 与主动内容

Artifact 元数据与 Content 分离。每个 Artifact 只能有一个 producer。

HTML、SVG 和其他主动内容默认使用 `Content-Disposition: attachment`。如果后续增加预览服务，该服务必须使用不同 Origin、无 Lens Cookie 的 sandbox，并设置严格 CSP。

## 17. 取消和迟到的 Result

Cancel 事务必须先把 Call 或 Run 置为终态。事务提交后，系统才能触发 AbortSignal 或终止 Worker。

如果 Call 已经派发且可能产生副作用，系统必须设置 `outcome_unknown=true`。Snapshot 的状态文本固定为“可能已经执行”。

终态后到达的执行结果必须调用 `RecordLateResult`。系统默认只保存摘要值、长度和审计元数据。只有 Runtime 配置明确允许时，系统才保存 Raw Content。

late Result 不生成 PreparedResult，不运行 Finalizer，不进入 Context，也不恢复 Run。
