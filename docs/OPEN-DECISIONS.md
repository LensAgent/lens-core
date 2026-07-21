# Open Decisions

Grilling 期间因为暂时无法自信地敲定而**推迟或临时决定**的事项——用户存在知识缺口、经验缺口，或当下无法预判，于是通过降风险而不是强行拍板。这些事项必须保留当前 placeholder、风险、可逆性和重访触发条件。

Phase 0 的功能验证证据和发布 review gate 见 [Phase 0 retro](./retro/phase-0-harness_v1.md)；本次收尾不关闭下列架构未决项。

---

<a id="od-test-runtime"></a>
## 测试框架与跨 runtime 基线

**Status:** provisional
**VISION landing:** [VISION](./VISION.md) · `V-OPEN-007`

**Current placeholder:** Phase 0 使用 Node.js LTS、pnpm、ESM、tsc/tsx、Vitest；核心接口不依赖具体测试 runner。产品级方案仍需在 Node 与 Bun 上验证。

**Why deferred:** Phase 0 已证明一条可运行纵切，但尚无跨平台 CI、正式发布和 Bun adapter 经验，不能据此固化产品级工具链。

**Reversibility:** 一个迭代级；测试边界已与核心模块隔离。

**Revisit when:** 完成 Windows/Linux/macOS CI、需要正式发布、加入 Bun adapter，或工具链成为多个前端/服务的共享约束时。

---

<a id="od-http-route"></a>
## HTTP route 形态

**Status:** open
**VISION landing:** [VISION](./VISION.md) · `V-CTRL-005`、`V-CTRL-007`

**Current placeholder:** service 层固定 typed Command/Query/event contract，HTTP adapter 保持可替换。Phase 0 使用资源型 `/runs` 路由验证闭环，但不把这组路由视为最终产品 API。

**Why deferred:** typed command/query 入口与资源型路由都能承载控制能力，过早锁定会把前端接入偏好写进核心。

**Revisit when:** OpenAPI 3.1 初稿和第一个前端 consumer 出现后，用实际查询、修订和事件订阅复杂度评估。

---

<a id="od-external-auth"></a>
## Bearer token 防重放与外部认证策略

**Status:** open
**VISION landing:** [VISION](./VISION.md) · `V-OPEN-003`

**Current placeholder:** 外部绑定必须认证，不允许匿名。RSA Client 认证已由 [ADR-0010](./adr/0010-rsa-request-signing.md) 决定（RFC 9421 + `rsa-pss-sha512` + per-request nonce + 重启隔离），本条只覆盖剩余的 bearer token（预定义 token）路径与外部绑定的整体认证策略选择（何时用 bearer、何时用 RSA、二者能否共存）。默认 loopback，外部绑定显式开启；明文 HTTP 若配置必须在 UI 与 backend logs 警告。

**Why deferred:** bearer token 的防重放（绑定 clientId、TTL、旋转、重放窗口）与 SSH 式短期会话各有复杂度，需结合代理部署、客户端数量和密钥管理验证；RSA 与 bearer 是否共存、何时切换也待外部绑定形态明确。

**Risk:** 不能允许可重放的控制请求，尤其是中断、修改配置和 call replay。

**Revisit when:** 外部绑定进入实现前完成安全 spike；在选定 bearer 机制前不得开放匿名或无重放防护的外部控制。RSA 路径实现时按 ADR-0010 + [permissions](./permissions.md) + [control-api §5](./control-api.md) 强制双人逐行审。

---

<a id="od-websocket"></a>
## WebSocket 与双向 transport

**Status:** provisional
**VISION landing:** [VISION](./VISION.md) · `V-OPEN-004`

**Current placeholder:** Phase 0 使用 HTTP Command/Query + SSE；HTTP 负责 create/status/history/cancel，SSE 负责事件回放和直播。未来 WebSocket 复用相同 event、cursor 和 command contract，不另造领域模型。

**Why deferred:** Phase 0 客户端只发送非流式 HTTP 命令/查询，事件由 server 单向流出；尚无执行中审批、Context 修改或暂停/恢复的真实交互需求。

**Reversibility:** 一个迭代级至季度级；transport 已位于 adapter 边界。

**Revisit when:** 首个前端需要双向长连接，或 HTTP 命令 + SSE 无法满足交互与连接成本要求时。

---

<a id="od-transparency"></a>
## 透明性的“头条含义”

**Status:** provisional
**VISION landing:** [VISION](./VISION.md) · `V-OPEN-001`

**Why deferred:** 经验缺口 + 无法预判。信息流可见、执行前请示、决策可审计可回滚三种透明维度的相对价值，需要原型和真实编程任务验证。

**Current placeholder:** 把透明作为多层原则写入 README 与架构，领先假设是信息流可见；架构上预留 input 可见、pre-action 请示、post-action 审计三个接入点，启动阶段不把任一维度固化为完整产品能力。

**Reversibility:** 一个迭代级；README 和架构接入点可低成本调整。

**Revisit when:** 完成 walking skeleton 后用至少 3 个真实编程任务验证，收到首个外部试用反馈，或需要写对外宣传文案时。

---

<a id="od-project-posture"></a>
## 项目姿态

**Status:** deferred
**VISION landing:** [VISION](./VISION.md) · `V-SCOPE-006`

**Why deferred:** 是否商业化、是否接受外部贡献当前没有足够信息判断；全量开源、open core 和私有内部对 README、PR 文化和仓库公开策略的影响是结构性的。

**Current placeholder:** 整个 Lens 产品采用 MIT 开源协议，但不等同于已经决定公开方式、外部贡献政策或商业模式；相关文案继续保持中性。

**Reversibility:** 小时级到一个迭代。

**Revisit when:** 准备首次对外公开、接受第一个外部贡献者，或商业化意图明确时。

---

<a id="od-loop-protection"></a>
## Phase 0 Harness — 无限循环保护是否进入产品行为？

**Status:** deferred
**VISION landing:** [VISION](./VISION.md) · 来源映射（暂不进入规范正文）

**Why deferred:** 当前目标是验证错误恢复代码质量，尚无真实模型和运行任务数据判断最大轮次、重复错误熔断或资源上限。

**Current placeholder:** 不设置最大轮次或默认 timeout；保留协作式 cancel 和 `AbortSignal`，客户端可主动结束 Run。

**Reversibility:** 小时级；增加计数器和策略配置不要求改变 Phase 0 事件基本形状。

**Trigger — revisit when:** 接入真实模型、出现持续工具调用导致实际资源风险，或准备把 Harness 用于长时间真实编程任务时。

---

<a id="od-multi-tool"></a>
## Phase 0 Harness — 多工具调用采用顺序还是并行？

**Status:** deferred
**VISION landing:** [VISION](./VISION.md) · 来源映射（暂不进入规范正文）

**Why deferred:** Phase 0 仅需验证单工具调用闭环，当前无法预判 provider 是否返回多个调用，以及工具是否存在副作用和依赖关系。

**Current placeholder:** 每个模型响应最多一个工具调用；多个调用作为 `MODEL_RESPONSE_INVALID` 反馈模型，不执行任何调用。

**Reversibility:** 一个迭代级；内部 `ModelResult` 和事件 envelope 已为后续扩展保留位置。

**Trigger — revisit when:** 接入真实 provider 返回多个工具调用，或真实任务明确需要顺序/并行工具编排时。

---

<a id="od-wait-cardinality"></a>
## Wait cardinality — 同一个 Run 是否允许多个 active Wait？

**Status:** deferred
**VISION landing:** [VISION](./VISION.md) · 来源映射（暂不进入规范正文）

**Why deferred:** 需要先研究 OpenCode 与 Codex 对并行 tool call、审批队列、部分批准和拒绝传播的实际实现，当前没有足够依据决定首版是否值得承担多 Wait 状态复杂度。

**Current placeholder:** `waiting-list` 从首版起返回集合，但运行时暂时限制每个 Run 同时最多一个 active Wait；LLM 产生多个待批调用时先串行处理，不固化多 Wait 的持久化和恢复语义。

**Reversibility:** 约一个 sprint；查询 contract 无需改变，但要扩展 Wait 投影、Agent 恢复条件、部分解决和失效规则。

**Trigger — revisit when:** 实现首个支持并行 tool call 的 provider adapter 或 approval projection 前，对照 OpenCode 与 Codex 源码/行为完成 spike，并用“部分批准、部分拒绝、断线恢复”场景作决定。

---

<a id="od-provider"></a>
## Phase 0 Harness — 真实模型与 provider adapter 选什么？

**Status:** deferred
**VISION landing:** [VISION](./VISION.md) · 来源映射（暂不进入规范正文）

**Why deferred:** 当前没有 provider、凭据和真实任务数据，无法判断 adapter SDK、原始响应解析和模型协议兼容性的长期取舍。

**Current placeholder:** Harness 只依赖 typed `ModelPort`；Phase 0 使用 fake model/adapter 覆盖 `turn`、`invalid` 和 `unavailable`。

**Reversibility:** 一个迭代级；provider 实现位于 ModelPort 边界之后，不改变 Harness 状态机。

**Trigger — revisit when:** 选择第一个真实模型 provider，或开始使用真实编程任务验证 Harness 时。

---

<a id="od-tool-timeout"></a>
## Phase 0 Harness — 工具 timeout 与强制终止策略是什么？

**Status:** deferred
**VISION landing:** [VISION](./VISION.md) · 来源映射（暂不进入规范正文）

**Why deferred:** 当前只有 deterministic tool 和 fake tool，无法预判文件、进程、网络工具的执行时间、可取消性和跨平台终止行为。

**Current placeholder:** 工具执行支持 `AbortSignal`，不设置默认 timeout，不强杀不响应取消的任务。

**Reversibility:** 一个迭代级至季度级，取决于首个有副作用工具的执行模型。

**Trigger — revisit when:** 接入第一个可能阻塞的真实工具，或协作式 cancel 无法满足资源回收要求时。

---

<a id="od-run-history"></a>
## Phase 0 Harness — Run 历史是否需要持久化？

**Status:** deferred
**VISION landing:** [VISION](./VISION.md) · 来源映射（暂不进入规范正文）

**Why deferred:** Phase 0 只验证事件产生、回放和 HTTP history，尚无重启恢复、多实例部署或历史保留周期的实际需求。

**Current placeholder:** 使用进程内 EventStore；支持运行期间 history/SSE replay，server 重启后历史丢失。

**Reversibility:** 一个迭代级至季度级；EventStore 已作为边界抽象，后续可替换文件或数据库实现。

**Trigger — revisit when:** 需要跨 server 重启读取历史、运行多实例，或外部用户要求长期审计记录时。

---

<a id="od-remote-server"></a>
## Phase 0 Harness — Server 是否允许远程访问？

**Status:** deferred
**VISION landing:** [VISION](./VISION.md) · `V-CTRL-006`、`V-OPEN-003`

**Why deferred:** Server 持有模型和工具执行权，当前没有认证、授权和远程部署方案；开放 host 会扩大执行面。

**Current placeholder:** 默认只绑定 loopback，不做认证；Phase 0 不提供 CORS 或远程访问承诺。

**Reversibility:** 小时级至一个迭代；增加认证前必须重新审查工具权限和部署边界。

**Trigger — revisit when:** 前端需要跨设备连接、server 需要非 loopback 绑定，或首次设计远程部署时。

---

<a id="od-sqlite-encryption"></a>
## SQLite encryption — 如何实现可迁移整库加密与运行时密钥保护？

**Status:** deferred
**VISION landing:** [VISION](./VISION.md) · `V-SEC-005`、`V-OPEN-006`

**Why deferred:** 整库加密库、Node/Bun/三平台兼容、KDF、GUI 解锁通道、key-file 处理、运行时安全内存、轮换和备份共同构成安全边界，当前没有足够实现与审计依据。纯软件也不能承诺抵抗管理员、内核或完整进程内存读取。

**Current placeholder:** 只定义 `StorageEncryptionProvider` capability boundary 和版本 metadata，唯一实现为 `unencrypted`；任何启用加密的请求都稳定返回 `not_implemented`。Provisional 目标是用户可选、可迁移、Lens 不持久保存密钥，候选输入为口令或外部 key 文件，解锁材料不进入 HTTP、事件、日志或 Effective Context。

**Reversibility:** 一个 sprint；当前没有加密数据格式或公开 unlock contract，仍可在安全 spike 后替换 provider interface 与启动流程。

**Trigger — revisit when:** 开始首个加密 storage vertical slice 前，完成人工安全设计审查，并验证候选方案在 Node、Bun、Windows、Linux、macOS 上对主库、WAL、临时文件、备份、迁移、轮换和内存清理的行为；在此之前不得宣称支持加密。

---

<a id="od-event-envelope"></a>
## Phase 0 与全局 Event envelope 的关系

**Status:** provisional
**VISION landing:** [VISION](./VISION.md) · 来源映射（暂不进入规范正文）

**Why deferred:** 全局事件模型要求 `eventId`、`occurredAt`、actor、Project/Task/Thread/Agent 关联和 schema version；Phase 0 尚未实现这些领域对象，补默认值会制造虚假身份。

**Current placeholder:** Phase 0 保持 `protocolVersion: "0.1"`、`runId`、`seq`、`type`、`payload` 的精简 Run-scoped envelope；不伪造全局身份字段。Run 的 status snapshot（RunSnapshot）在 Phase 0 是 side-channel 投影（由 RunManager 在 promise resolve/reject 时赋值），不从事件流派生、不可从事件库重建；event-model §3 的「投影可重建」是全局 SQLite 事件模型目标，Phase 0 暂不满足。未来通过版本化迁移接入全局事件模型。

**Reversibility:** 一个迭代级至季度级；Phase 0 事件 store 与 transport 已隔离。

**Trigger — revisit when:** 首个全局 Project/Task/Thread/Agent 运行纵切开始实现，或需要让 Phase 0 事件进入长期 SQLite 事件库时。

---

<a id="od-event-evolution"></a>
## Event schema evolution — 第二版事件如何兼容既有历史？

**Status:** deferred
**VISION landing:** [VISION](./VISION.md) · 来源映射（暂不进入规范正文）

**Why deferred:** 项目尚无运行代码或持久历史，也没有任何 eventType 的第二版 schema，当前无法用真实变化评估 upcaster、迁移或多版本读取成本。

**Current placeholder:** event envelope 保留 schemaVersion，并预留 `EventUpcaster` compatibility boundary；当前每种 eventType 只支持现行版本。未知版本明确失败并保留原始 bytes，不猜测解析、不改写 payload，也不承诺跨版本 projection 重建。

**Reversibility:** 数天至一个 sprint；在产生第二版 schema 或发布包含持久历史的版本前，接口与策略仍可调整。

**Trigger — revisit when:** 任一 eventType 首次需要 schemaVersion 2，或准备发布首个必须跨版本读取既有事件库的版本时，用真实 schema diff 决定并测试兼容策略。

---

<a id="od-toolchain"></a>
## 产品级 TypeScript 工具链 — Node/Bun 与发布基线最终如何固化？

**Status:** provisional
**VISION landing:** [VISION](./VISION.md) · `V-OPEN-007`

**Why deferred:** Phase 0 只需要一个稳定、可替换的开发基线，当前没有足够跨平台 CI 和正式发布经验判断产品级 runtime、打包和测试方案。

**Current placeholder:** Phase 0 使用 Node.js LTS、pnpm、ESM、tsc/tsx、Vitest、Ajv Draft-07 和 UUIDv7；核心保持 runtime-independent。产品方向保留 Node/Bun、tsup 和跨平台验证。

**Reversibility:** 一个迭代级至季度级；Phase 0 server adapter 与核心接口分离。

**Trigger — revisit when:** 需要正式发布、完成 Windows/Linux/macOS CI、加入 Bun adapter，或工具链成为多个前端/服务的共享约束时。

---

<a id="od-local-threat"></a>
## Local process threat model — Lens 应防哪些本地进程？

**Status:** deferred
**VISION landing:** [VISION](./VISION.md) · `V-SEC-004`、`V-OPEN-002`

**Why deferred:** 尚未确定首版只防恶意网页、还要隔离其他 OS 用户，还是需要防同一用户下的不可信进程。不同边界分别需要 Host/Origin、Client credential/ACL IPC、独立服务账户或外部信任根，复杂度差异很大。

**Current placeholder:** 预留 `LocalSecurityMode` boundary，当前模式固定为 `trusted-local`：loopback 免认证，Host/Origin/CORS 只降低网页攻击，所有能连接本机端口的进程都视为完整 Owner。文档和 UI 不得声称能够防恶意本地进程；Task Persistent Reveal 也继承这一边界。

**Reversibility:** 约一个 sprint；当前没有运行代码或已发布 Client credential contract，在实现 listener 前仍可改为 authenticated local 或 ACL IPC。

**Trigger — revisit when:** 实现首个 loopback control listener、GUI launcher 或 Task Persistent Reveal vertical slice 前，完成桌面威胁建模，至少覆盖恶意网页、其他 OS 用户、同用户进程、调试器/管理员四类攻击者。

---

<a id="od-conversation-api"></a>
## Phase 0 Conversation — Conversation API 的公开形状是什么？

**Status:** deferred
**VISION landing:** [VISION](./VISION.md) · `V-DOM-004`、`V-OPEN-005`

**Why deferred:** 当前没有前端连续对话、Conversation 列表或跨 Run 操作的真实需求，提前设计资源、权限和历史接口会把未来产品模型固化得过早。

**Current placeholder:** Conversation 作为未来用户级容器，可包含多个 Run；一个 Run 最多属于一个 Conversation。Phase 0 完全不暴露 `conversationId`、Conversation endpoint 或 Conversation history，所有 API 保持 run-scoped。

**Reversibility:** 一个迭代级；新增资源和 endpoint 不要求改变既有 Run API。

**Trigger — revisit when:** webui、tui 或其他客户端需要“继续某段对话”、展示 Conversation 历史，或需要对多个 Run 做统一操作时。

---

<a id="od-cross-run-context"></a>
## Phase 0 Conversation — 跨 Run Context 如何显式选择？

**Status:** deferred
**VISION landing:** [VISION](./VISION.md) · `V-DOM-003`、`V-DOM-004`、`V-OPEN-005`

**Why deferred:** 尚无真实任务数据说明用户需要自动继承哪些历史、如何截断 Context，或是否需要用户编辑和确认继承范围。

**Current placeholder:** 不同 Run 默认不共享 transcript 或 Context；未来若需要连续上下文，采用显式 Context 选择或 snapshot，不默认自动继承前序 Run。

**Reversibility:** 一个迭代级至季度级；Context 选择可以作为 Conversation API 的增量能力加入。

**Trigger — revisit when:** 真实客户端出现跨 Run 继续工作流的需求，或连续任务测试表明 Run 隔离导致明显重复输入和上下文丢失时。

---

<a id="od-tool-failure"></a>
## tool.call 失败的协议形态 — harness.error 还是 tool.result？

**Status:** deferred
**VISION landing:** [VISION](./VISION.md) · 来源映射（暂不进入规范正文）

**Why deferred:** Phase 0 为简化事件形状，对 `TOOL_NOT_FOUND` / `TOOL_ARGUMENTS_INVALID` 用 `harness.error(recoverable)` 替代配对 `tool.result`；是否在未来 phase 统一为 `tool.result(ok:false)` 取决于多消费者（UI、跨进程订阅、外部审计）重建 tool 生命周期的真实需求，当前只有 CLI/SSE 单消费者，无法预判。

**Current placeholder:** `TOOL_NOT_FOUND` / `INVALID` 只发 `harness.error(recoverable=true)`，不发 `tool.result`；消费者识别为 tool.call 失败终止符。[event-model §4](./event-model.md) 已声明。

**Reversibility:** 一个迭代级；事件 envelope 与消费者契约位于 adapter 边界。

**Trigger — revisit when:** 首个非 CLI/SSE 消费者（UI、外部审计、跨进程订阅）出现，或 tool 生命周期重建因缺配对 `tool.result` 出现歧义时，决定是否统一为 `tool.result`。

---

<a id="od-command-id"></a>
## Phase 0 control API — commandId 去重与 expectedVersion 未实现

**Status:** provisional
**VISION landing:** [VISION](./VISION.md) · `V-CTRL-005`（当前仅为全局目标映射）

**Why deferred:** control-api.md §2 描述的 commandId 永久去重、canonical request hash、expectedVersion conflict error 是全局 control plane 能力；Phase 0 HTTP adapter 只实现 `/runs` POST/GET/history/cancel/events，无 commandId 处理、无 expectedVersion、无 conflict error code。文档声称与代码现状存在被误读为矛盾的风险。

**Current placeholder:** Phase 0 HTTP adapter 无幂等去重与乐观并发控制；重复 `POST /runs` 会创建多个 Run。

**Reversibility:** 一个迭代级；位于 adapter 边界。

**Trigger — revisit when:** 实现首个非 Phase 0 control API 纵切（带 expectedVersion 的 Policy/Plan revision、command 幂等）前。

---

<a id="od-loopback-csrf"></a>
## Phase 0 loopback Host/Origin/CSRF 校验未实现

**Status:** provisional
**VISION landing:** [VISION](./VISION.md) · `V-CTRL-006`（当前仅为安全缺口映射）

**Why deferred:** control-api.md §5 要求 loopback 校验 Host allowlist、Origin allowlist、拒绝跨域、拒绝 simple Content-Type；Phase 0 Express app 无任何 Host/Origin/CORS 中间件。ADR-0007 已声明 Phase 0 不提供远程访问，但本地 CSRF 防护同样未实现。

**Current placeholder:** Phase 0 仅适用于隔离开发环境；任意本地网页可对 loopback 端口发跨站请求（`POST /runs` 用 `application/json` 触发预检提供部分缓解）。

**Reversibility:** 小时级至一个迭代；中间件位于 adapter 边界。

**Trigger — revisit when:** 实现首个 loopback control listener、GUI launcher 或开放非 loopback 绑定前，完成桌面威胁建模（与 LocalSecurityMode 条目联动）。

---

<a id="od-event-naming"></a>
## Phase 0 event type 命名映射

**Status:** provisional
**VISION landing:** [VISION](./VISION.md) · 来源映射（暂不进入规范正文）

**Why deferred:** Phase 0 实现用 `model.turn` / `tool.call` / `tool.result` / `harness.error`；全局 event-model 用 `llm.*` / `call.*` 前缀，且 §4 顶层分类未列 `harness.*` 类。命名分歧此前未在 OPEN-DECISIONS 显式标注，存在被误读为文档矛盾的风险。

**Current placeholder:** Phase 0 用 Run-scoped 简短事件名；全局事件模型落地时按映射表迁移（`model.turn→llm.*`、`tool.call/result→call.*`、`harness.error` 归入对应 prefix 或保留），EventUpcaster 兼容。

**Reversibility:** 一个迭代级；位于 envelope 边界。

**Trigger — revisit when:** 首个全局 Project/Task/Thread/Agent 运行纵切开始实现，或 Phase 0 事件进入长期 SQLite 事件库时，按映射表迁移并测试 EventUpcaster。

---

<a id="od-doc-audit"></a>
## 构想文档审计 — T4–T8 候选分批处理

**Status:** deferred
**VISION landing:** [VISION](./VISION.md) · 来源映射（治理事项，不进入产品规范正文）

**Why deferred:** 2026-07-20 构想文档审计发现约 94 条候选。产品与设计方向相关的结论已经通过 VISION 重构完成第一轮归并；剩余跨文档矛盾、控制权限事件缺口、边界场景和表述改进仍需要结合真实实现与领域细化分批处理，不能一次性拍板。

**Current placeholder:** [VISION](./VISION.md) 现在是产品与设计意图的 canonical source，已将稳定约束、产品影响明显的暂定方向、设计派生规则和 ADR/OD 来源映射落盘。T4–T8 中纯技术、Phase 0 和文档治理事项继续留在本文件及 [docs-content-audit retro](./retro/docs-content-audit_v1.md)，不得被 VISION 正文提前固化。

**Reversibility:** 一个迭代级；均为文档层改动。

**Trigger — revisit when:** 实现首个 Policy aggregate / Budget / list query 等相关控制纵切时按 T5 对应条目决策；或下次文档治理 sprint 集中处理 T4/T6/T8，并同步更新 VISION 的受影响 ID 和来源映射。

---

<a id="od-branching"></a>
## branching.md 任务分支命名与 git ref 冲突

**Status:** deferred
**VISION landing:** [VISION](./VISION.md) · 来源映射（治理事项，不进入产品规范正文）

**Why deferred:** `branching.md §1` 写任务分支为 `u/<name>/<task>`（斜杠嵌套），但 git ref 规则不允许 `u/<name>`（文件）与 `u/<name>/<task>`（目录）共存 —— 实测创建 `u/miao/docs-governance` 时报 `cannot lock ref`。项目实际惯例用 `u/<name>-<task>`（连字符，如 `u/tuna-phase0-closeout`、`u/miao-docs-governance`）。文档与实际不一致，需修正 `branching.md`，但属文档治理，不阻塞当前 PR。

**Current placeholder:** 任务分支实际用 `u/<name>-<task>`（连字符）；`branching.md` 文档仍写 `u/<name>/<task>`（待修正）。

**Reversibility:** 小时级；纯文档改动。

**Trigger — revisit when:** 下次文档治理 sprint，或有人按 `branching.md` 字面创建嵌套分支踩坑时，修正 §1/§2/§3 为 `u/<name>-<task>`。
