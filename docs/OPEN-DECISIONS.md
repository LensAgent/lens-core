# Open Decisions

Grilling 期间因为暂时无法自信地敲定而**推迟或临时决定**的事项——用户存在知识缺口、经验缺口，或当下无法预判，于是通过降风险而不是强行拍板。这些事项必须保留当前 placeholder、风险、可逆性和重访触发条件。

Phase 0 的功能验证证据和发布 review gate 见 [Phase 0 retro](./retro/phase-0-harness_v1.md)。Phase 0 是探索性兼容产物，不是严格遵守当前 Lens 方法论的首条产品纵切；下列 `Phase 0` 条目主要记录其历史边界，不得反向约束首条验收纵切或把缺失能力升级为产品非目标。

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
## Phase 0 Harness — 无限循环保护与 LLM 输出循环检测是否进入产品行为？

**Status:** provisional
**VISION landing:** [VISION](./VISION.md) · `V-ACC-001`

**Why deferred:** 预算维度、真实模型的重复输出形态、跨 provider 的检测可靠性和可接受误报率仍缺少任务数据；当前只能先固定安全边界，不能固化默认数值或具体算法。

**Current placeholder:** 首条验收纵切加入可观测、可取消、可配置的预算守卫，至少覆盖 provider attempt 次数、Capability 调用次数和总运行时长；不固化默认数值。Lens 对规范化后的 LLM stream 做增量 LLM output loop detection，发现重复或无进展输出时立即通过取消边界中断当前 provider stream，保留已收到的 partial output、检测依据和结构化 `llm.loop-detected` 事实，不静默丢弃、不自动重发相同 request snapshot。检测触发后 Run 进入 `suspended`（reason=`llm_output_loop`），不自动 resume/retry；Owner 查看事实后，必须显式选择修改 Window 后恢复，或派生新 Run 重试。另行统计同一 operation ID 的 Capability selection loop：连续的特化冲突、通用工具拒绝或不可用失败达到独立可配置上限时，中断 provider request，保留原始 Call/Result 和 `capability-selection-loop-detected` 事实，Run 进入 `suspended(reason=capability_selection_loop)`，不自动 fallback/resume/retry；Owner 可修改 Window/Policy 后恢复，或使用 Owner-direct `capability-override`。两类状态都表示安全中断，不把检测误记为 provider 正常完成，也不声称外部副作用已回滚。

**Reversibility:** 一个迭代级；预算策略、检测器和事件 projection 位于 Agent loop 与 Provider adapter 边界，可调整阈值或升级算法而不改写原始事实。

**Trigger — revisit when:** 接入真实 provider 并获得多类 Coding 任务的输出样本后，测量误报/漏报、长输出成本和恢复体验；或出现检测后 Run 状态、resume/retry 语义无法由当前模型解释时。

---

<a id="od-multi-tool"></a>
## Phase 0 Harness — 多工具调用采用顺序还是并行？

**Status:** provisional
**VISION landing:** [VISION](./VISION.md) · `V-ACC-001`；当前仅固化首条验收纵切的顺序执行 placeholder

**Why deferred:** 首条纵切需要先验证多个调用的事件、权限和恢复语义，但真实 provider 的调用依赖关系、工具副作用和并发收益仍缺少任务数据。

**Current placeholder:** 首条验收纵切允许模型响应包含多个 tool call；Lens 按 provider 返回顺序持久化并顺序执行，逐个经过权限和 Result 管线。并行执行不作为当前产品契约，且不改变 `waiting-list` 的集合查询边界。

**Reversibility:** 一个迭代级；内部 `ModelResult` 和事件 envelope 已为后续扩展保留位置。

**Trigger — revisit when:** 首条纵切完成后出现真实任务需要独立工具并发、混合审批或部分成功收束，且能用事件顺序、unknown outcome 和恢复测试验证并发不会削弱 Owner 控制时。

---

<a id="od-wait-cardinality"></a>
## Wait cardinality — 同一个 Run 是否允许多个 active Wait？

**Status:** deferred
**VISION landing:** [VISION](./VISION.md) · 来源映射（暂不进入规范正文）

**Why deferred:** 用户目前无法在缺少真实并行审批经验时判断首版是否值得承担多 Wait 状态复杂度；还需要研究 OpenCode 与 Codex 对并行 tool call、审批队列、部分批准和拒绝传播的实际实现。

**Current placeholder:** `waiting-list` 从首版起返回集合，但运行时暂时限制每个 Run 同时最多一个 active Wait；LLM 产生多个待批调用时先串行处理，不固化多 Wait 的持久化和恢复语义。该限制是可逆的首条纵切 placeholder，不是最终产品承诺。

**Reversibility:** 约一个 sprint；查询 contract 无需改变，但要扩展 Wait 投影、Agent 恢复条件、部分解决和失效规则。

**Trigger — revisit when:** 实现首个支持并行 tool call 的 provider adapter 或 approval projection 前，对照 OpenCode 与 Codex 源码/行为完成 spike，并用“部分批准、部分拒绝、断线恢复”场景作决定。

---

<a id="od-provider"></a>
## Phase 0 Harness — 真实模型与 provider adapter 选什么？

**Status:** deferred
**VISION landing:** [VISION](./VISION.md) · 来源映射（暂不进入规范正文）

**Why deferred:** 当前没有 provider、凭据和真实任务数据，无法判断真实 adapter 与 scripted fake 的职责比例、原始响应解析和模型协议兼容性的长期取舍；只用 fake 可能漏掉真实协议问题，只用真实 provider 又会削弱恢复和故障测试的确定性。

**Current placeholder:** Harness 只依赖 Lens-owned typed `ModelPort.stream()`；确定性 scripted fake 负责主测试和故障注入，覆盖多 tool call、partial stream、invalid response、timeout、retry 和恢复。首条纵切可以在不固化默认 provider 的前提下做真实 adapter spike，但“fake 主测试＋真实 provider 兼容验证”暂不作为必须的产品验收契约。

**Reversibility:** 一个迭代级；provider 实现位于 ModelPort 边界之后，不改变 Harness 状态机。

**Trigger — revisit when:** 首条持久化纵切开始接入真实编程任务，或需要发布一个真实 Provider adapter 时，比较 fake 与真实 adapter 的测试覆盖、协议差异、成本和恢复证据后再决定职责比例。

---

<a id="od-provider-capability-source"></a>
## Provider capability declaration 是否能驱动 Lens Capability catalog？

**Status:** provisional
**VISION landing:** [VISION](./VISION.md) · `V-CTRL-001`（当前仅作为安全边界来源）

**Why deferred:** 不同 provider/MCP 协议对 tool schema、capability discovery、版本、撤销和动态 catalog 的表达不同；当前没有真实 adapter 和安全审计依据，无法决定 provider declaration 应只作为兼容 metadata，还是允许受限映射到 Lens catalog。模型输入本身也不应获得扩大执行面的权力。

**Current placeholder:** Provider 或模型自报的 tool schema、capability declaration 和上下文能力只作为不可信兼容信息，不能创建、启用或提升 Lens Capability。可执行面只来自 Lens-owned registry 和 Owner 已显式启用的 MCP；未知或未启用的请求先记录 Call，再以 `call.result(ok=false)` 收束，不执行。

**Reversibility:** 一个 sprint；未来可以在 registry 边界增加经过校验和 Owner 确认的 declaration 映射，不需要改变 Call、Result 或权限管线。

**Trigger — revisit when:** 首个真实 provider/MCP adapter 需要动态 catalog 或 provider tool schema 兼容时，完成 schema、版本、撤销、Owner 确认和安全审计 spike；在此之前不得让 provider declaration 自动扩大 Capability 执行面。

---

<a id="od-memory"></a>
## 跨 Run Memory 是否进入产品？

**Status:** provisional
**VISION landing:** [VISION](./VISION.md) · `V-OPEN-008`

**Why deferred:** 用户已确认 Memory 有价值，但当前没有足够真实客户端需求来判断记忆的写入触发、召回质量、项目隔离、删除范围和 Owner 维护成本；隐式记忆还会与 History、Compression、Skill 和 Window 的边界混淆。

**Current placeholder:** Memory 不进入首条或第二条验收纵切。未来若加入，Memory 只能作为显式、项目隔离、Owner 可查看/修改/删除、带版本与 provenance 的 Context source；Agent 不得静默写入，召回候选、选中/排除原因和实际进入 Effective Context 的内容必须可追溯。Memory 不能改变 Policy、权限、Owner 身份或 Capability 授权。

**Reversibility:** 一个 sprint 至一个季度；在没有公开 Memory API 和历史数据格式前，可以独立增加或取消该 Context source，不改变 Run/Call 事实。

**Trigger — revisit when:** 真实客户端需要跨 Run 继续工作、重复输入成为主要摩擦，或三条以上任务样本证明 Compression/显式 Context snapshot 无法替代跨会话召回时，先做 Memory retrieval/write spike 和 Owner 维护体验验证。

---

<a id="od-model-presets"></a>
## Model Preset 的作用域、选择和 fallback 如何设计？

**Status:** provisional
**VISION landing:** [VISION](./VISION.md) · `V-PROD-005`

**Why deferred:** 用户目前无法在缺少真实多项目使用经验和 Agent 自主选择数据时判断 preset 作用域、继承与切换权；同时多 Provider/Model 的真实可用性、成本、上下文能力、视觉输入支持、限流和 fallback 行为尚未有任务数据。自动按场景路由、preset 作用域（Owner/Project/Agent/Task）、Agent 是否能提出或应用切换，以及模型不可用时的降级体验都会显著影响控制语义。

**Current placeholder:** Lens 支持 Owner 定义的命名 Model Preset，可表达用途/场景描述（例如视觉、前端、文本、代码）、primary provider/model、有序 fallback、版本、能力需求（例如视觉输入、tool calling、structured output、最小上下文容量）、`credentialRef` 和非秘密模型参数/配置引用；Model Profile 组合多个 Preset，并按 request role 绑定 `executionPreset`、`compressionPreset`、`reviewPreset`。Preset/Profile 不保存 API key、token 或私钥原文，也不捆绑隐式 system prompt、Skill、工具集或权限策略；这些分别由 Context/Skill、Capability registry 和 Policy 管理。首条纵切采用显式选择 Profile/Preset，不自动根据自然语言场景隐式切换；Profile 只一层引用 Preset，不嵌套其他 Profile，也不做 provider/model、fallback、参数或能力要求的字段级 override；需要不同配置时创建新的 Preset revision。Profile 暂存于 Owner 级 registry，Agent/Task/Run 只引用 `profileId + revision`，不复制配置或凭据。未配置 compression role 时才显式回退到 execution，review 不跟随 execution 自动切换。Owner/Client 通过带 `expectedVersion` 的显式 command 设置当前 Agent Profile；Agent/LLM 可以提出切换建议，但不能自行应用，切换从下一次 request 生效。Provider adapter 在 request 前校验各 role Preset 的能力需求和 credentialRef，只有满足需求且凭据可解析的已配置 fallback 才能尝试；没有合适 fallback 时返回稳定的 `model_capability_mismatch` 或 credential/config 错误，不得静默丢弃视觉输入、工具调用或 structured output，也不得引入 Profile/Preset 之外的模型。选择后保存 profileId、profileRevision、role→preset revisions、解析出的 provider/model、credentialRef/config digest、实际 fallback/config 和 request/attempt snapshot，但不保存凭据原文。当前 request 尚未产生任何持久化文本、reasoning 或 tool-call 片段时，允许只沿对应 Preset 内已配置的 fallback 链自动切换，并记录每次 attempt；首个片段出现后禁止自动换模型，保留 partial output，进入可解释失败或恢复路径。Profile/Preset revision 只影响后续 request，不改变 Access、Risk、Policy、Context source priority 或 Capability 授权；Project 级作用域、覆盖、继承和更复杂的组合语义暂不固化。

**Resolved refinement:** Preset 的核心字段使用 Lens 可移植 schema；Provider 专有参数使用经 adapter schema 校验的 `adapterConfig`，不得包含秘密、Prompt 或未定义字段。Profile 不覆盖这些字段；不兼容配置变化通过新的 Preset revision 表达。

**Resolved refinement:** `credentialRef` 只允许引用 Owner 管理的 Credential Registry opaque ID；Project、Skill、LLM、MCP 和 Provider metadata 不能创建、覆盖或提供凭据值。resolver 校验 scope、Provider 兼容性和配置状态，所有 snapshot、事件、日志和错误只保留 ref/digest，不回显秘密。

**Reversibility:** 一个 sprint；Preset 位于 Agent config 与 Provider adapter 之间，保留 revision 和解析快照后，可以增加自动 routing 或扩大作用域而不改写已发送请求。

**Trigger — revisit when:** 首条持久化纵切使用至少两家真实 Provider、三类以上场景任务并获得成本/延迟/质量/限流数据后，决定是否开放自动 routing、Project/Task scope、能力匹配和跨 provider fallback；在此之前不得把场景标签当作隐式控制命令。

---

<a id="od-tool-timeout"></a>
## Phase 0 Harness — 工具 timeout 与强制终止策略是什么？

**Status:** provisional
**VISION landing:** [VISION](./VISION.md) · `V-ACC-001`；当前仅固化受控 adapter 的最小契约

**Why deferred:** 当前只有 deterministic tool 和 fake tool，无法预判文件、进程、网络工具的执行时间、可取消性和跨平台终止行为；完整 OS sandbox 与强制终止仍需威胁模型和平台验证。

**Current placeholder:** 首条验收纵切的副作用 Capability 通过受控 adapter 执行，至少支持显式 timeout、`AbortSignal`、输出限制和 `unknown outcome`；adapter 必须记录 cwd、环境变量和子进程归属。完整 OS sandbox、跨平台 force-kill 和默认 timeout 数值暂不固化。

**Reversibility:** 一个迭代级至季度级，取决于首个有副作用工具的执行模型。

**Trigger — revisit when:** 首条纵切接入真实 Shell/外部进程后，完成 Windows/Linux/macOS 的 timeout、取消、进程树回收和 unknown outcome 测试，或威胁模型要求 OS sandbox/强制终止时。

---

<a id="od-run-history"></a>
## Phase 0 Harness — Run 历史是否需要持久化？

**Status:** provisional
**VISION landing:** [VISION](./VISION.md) · `V-ACC-001`；Phase 0 继续保持内存兼容实现

**Why deferred:** Phase 0 的最小兼容实现不需要承担 SQLite 迁移，但首条验收纵切已经要求进程重启后的事件回放；存储增长、保留周期和完整全局 aggregate schema 仍需真实任务验证。

**Current placeholder:** Phase 0 继续使用进程内 EventStore，保留现有 Run-scoped API；首条验收纵切必须通过 SQLite event log、single writer、事务化 projection 和重启恢复验证，不把 Phase 0 的内存限制升级为产品能力。

**Reversibility:** 一个迭代级至季度级；EventStore 已作为边界抽象，后续可替换文件或数据库实现。

**Trigger — revisit when:** 首条持久化纵切开始实现时，确定 SQLite schema、migration、保留周期和事件增长管理；若未来需要跨实例写入或超出本地 SQLite 能力，再重访存储实现。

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
## Capability Call 失败的结果协议 — harness.error 还是 call.result？

**Status:** provisional
**VISION landing:** [VISION](./VISION.md) · `V-ACC-001`

**Why deferred:** Phase 0 与目标全局事件模型需要共存；精确的 Result schema、错误分类和 projection 字段仍需在持久化纵切与多消费者出现后验证，但目标生命周期语义已经确定。

**Current placeholder:** 目标全局协议中，每个 provider 输出的 tool-call intent 先追加可追踪 Call，再做工具查找和 schema 校验；`TOOL_NOT_FOUND`、`TOOL_ARGUMENTS_INVALID` 等确定失败使用配对 `call.result(ok=false)`，不得执行，无法确认外部副作用使用 `unknown outcome`，并保留原始错误与 causation。合法 Call 才继续进入 Access、Risk、Policy 和 approval 管线。Phase 0 继续只发 `harness.error(recoverable=true)` 作为兼容映射，不反向约束首条验收纵切。

**Reversibility:** 一个迭代级；事件 envelope 与消费者契约位于 adapter 边界。

**Trigger — revisit when:** 首条持久化纵切实现精确 Result schema、首个非 CLI/SSE 消费者出现，或需要把 Phase 0 历史事件纳入全局 projection 时，验证错误分类、upcaster 和兼容映射；不得回退为无配对终结事实的目标协议。

---

<a id="od-command-id"></a>
## Phase 0 control API — commandId 去重与 expectedVersion 未实现

**Status:** provisional
**VISION landing:** [VISION](./VISION.md) · `V-CTRL-005`、`V-ACC-001`（Phase 0 保留历史缺口，首条验收纵切必须实现）

**Why deferred:** control-api.md §2 描述的 commandId 永久去重、canonical request hash、expectedVersion conflict error 是全局 control plane 能力；Phase 0 HTTP adapter 只实现 `/runs` POST/GET/history/cancel/events，无 commandId 处理、无 expectedVersion、无 conflict error code。文档声称与代码现状存在被误读为矛盾的风险。

**Current placeholder:** Phase 0 HTTP adapter 继续无幂等去重与乐观并发控制；重复 `POST /runs` 会创建多个 Run。首条验收纵切不得沿用该简化，必须在持久化 command outcome 与事件事务中实现 commandId 去重和 expectedVersion conflict。

**Reversibility:** 一个迭代级；位于 adapter 边界。

**Trigger — revisit when:** 首条验收纵切进入 control API 实现，或开始实现首个带 expectedVersion 的 Policy/Plan revision 时。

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

**Resolved in current grill:** 列表型 query（`project-list`、`task-list`、`agent-list`、`run-list`）和 `command-get` 已纳入首条持久化纵切 DoD，并写入 `V-ACC-001` 与 [Control API](./control-api.md)。其 HTTP route、复杂过滤和完整分页 schema 仍可后置，不得据此提前固化 route 形态。

**Resolved in current grill:** 相同 `commandId` 的并发重复请求采用非阻塞 `in_progress` 语义；相同 canonical request hash 复用当前处理记录，hash 不同返回 `command_id_reused`，不重复执行。

**Resolved in current grill:** backend 重启后无法证明已完成的 `in_progress` command 进入 `recovery_required`，不自动重跑；该状态与外部副作用 `unknown outcome` 分离，Owner 必须显式恢复或派生新 command。

**Resolved in current grill:** recovery/retry 必须创建新的 `commandId`，通过 causation ref 关联原 command；原 command 的事件和 outcome 不可变。

**Resolved in current grill:** 不提供可直接重放旧 payload 的通用 recovery command；Owner 必须重新提交领域特定 command，并重新执行 schema、版本、权限、确认和副作用校验。

**Resolved in current grill:** `in_progress` 只在处理 lease 未过期时作为非阻塞结果返回；lease 必须有 owner、heartbeat/deadline 和可审计的过期边界。lease 过期时原子转为 `recovery_required`，避免进程内 worker 挂死后永久卡住。lease 时长、续租实现和 worker 监管方式仍属于实现验证，不固化默认数值。

---

<a id="od-policy-target-match"></a>
## Policy rule target 的详细 schema、匹配器和同层冲突优先级

**Status:** provisional
**VISION landing:** [VISION](./VISION.md) · `V-CTRL-001`、`V-CTRL-005`、`V-CTRL-009`、`V-SEC-001`

**Why deferred:** 结构化 selector 的方向已经确定，但首个 Policy aggregate 尚未实现，当前无法根据真实文件、Shell、网络和 MCP 规则样本判断字段粒度、有限 matcher 和同一 Policy 内的冲突优先级。过早锁死细节会让安全规则 schema 难以演进。

**Current placeholder:** `rule target` 使用带 discriminator 的结构化 selector，长期模型可表达 `operationId`、Capability/tool、路径、command 和 network/service target。首条纵切只实现 `operationId`、Capability/tool、规范化 workspace-relative path 三类，并优先精确 typed value；command 与 network/service target 延期到真实 Shell、进程和网络 adapter 出现后再实现。自然语言、任意正则、Shell 文本相似度和未定义字段不得参与授权。schema 不支持或校验失败时显式拒绝或进入保守 `ask`，不得静默忽略。详细字段、有限 glob/前缀/token matcher 和同层冲突顺序通过新 schema revision 决定。

**Reversibility:** 一个迭代级；新增 matcher 可通过 Policy schema revision 及新 Policy revision 兼容，不改写历史 rule target、decision 或 request snapshot。

**Revisit when:** 首个 Policy aggregate 实现并完成真实 path、command、network/service 和 MCP target 样本后，测量误匹配、表达能力和审计可解释性，再决定是否增加有限 matcher 与显式 priority。

**Resolved in current grill:** 首条纵切的 selector 实现范围固定为 `operationId`、Capability/tool、规范化 workspace-relative path；`command` 与 `network/service` 暂不实现，待真实 adapter 边界出现后重新评估。

---

<a id="od-list-consistency"></a>
## List query 跨分页是否需要稳定快照？

**Status:** provisional
**VISION landing:** [VISION](./VISION.md) · `V-CTRL-005`、`V-EVENT-002`、`V-ACC-001`

**Why deferred:** 稳定跨页快照需要固定 projection revision、cursor 生命周期、删除/归档对象的可见性和重启后的恢复语义；当前首条纵切主要验证对象导航、写后可读和事件追溯，尚无真实数据规模与分页交互证据判断这项复杂度是否值得承担。

**Current placeholder:** 首条纵切的每次 list query 在一致的 projection 读取边界内完成，并保证成功 command 后写后可读；不承诺跨分页稳定快照，后续页面可以反映查询期间已提交的新状态。事件 cursor、单对象 query 和 `command-get` 仍是事实恢复与幂等核验的依据。

**Reversibility:** 一个迭代级；可以在 query 层增加 projection revision、稳定 cursor 和快照保留，不改写事件、command outcome 或单对象 API。

**Trigger — revisit when:** 首条纵切出现真实的大规模 Task/Run 列表、分页期间频繁发生创建/归档/删除，或客户端需要跨页生成严格一致的导出/审计视图时。

---

<a id="od-stream-capture"></a>
## 流式响应的持久化粒度与 Canonical Event 边界

**Status:** deferred
**VISION landing:** [VISION](./VISION.md) · 来源映射（技术存储决策，暂不进入产品规范正文）

**Why deferred:** 逐 delta 写入 Canonical Event、分块 artifact 或只保存最终响应，分别影响 SQLite 增长、重启恢复、前端透明性和查询复杂度；当前缺少真实 provider 流量、响应大小和用户查看粒度数据，无法安全选择长期存储契约。

**Current placeholder:** 先固定 `StreamCapture` boundary：规范化后的完整流或已产生的 partial boundary 不得丢失，且必须能够与对应 request attempt 关联恢复；实时 delta、artifact 分块方式、是否逐 delta 持久化、哪些记录进入 Canonical Event 暂不固化。实现不得把未决定的存储细节暴露为稳定 API。

**Reversibility:** 一个迭代级至一个 sprint；保留原始规范化流和 request 引用后，可以在不改变用户侧事件语义的情况下调整 chunking 和 projection。

**Trigger — revisit when:** 首条单 Agent 纵切完成后，获得真实流量与存储测量，并完成“正常完成、流中断、backend 重启、SSE 断线、partial response 查询”场景的恢复验证时。

---

<a id="od-run-turn-attempt"></a>
## Run 内是否显式建模 Turn 与 Provider request attempt

**Status:** deferred
**VISION landing:** [VISION](./VISION.md) · 来源映射（运行时领域建模决策，暂不进入规范正文）

**Why deferred:** 显式 Turn/RequestAttempt 对 Provider retry、partial stream、fallback 和恢复查询很有帮助，但也会增加事件、projection 和 API 层级；当前尚无真实 provider、流量和跨 attempt 查询经验，无法判断它们应是领域对象、事件关联还是纯 runtime metadata。

**Current placeholder:** 首条验收纵切继续以 Run、Execution segment 和 Call 作为公开领域边界；runtime 可以在 `llm.*`、`call.*` 和 request snapshot 中记录可选 `turnId`、`requestAttemptId` 及 causation refs，但不把 Turn 或 RequestAttempt 固化为独立 aggregate 或稳定 API。旧 attempt 不覆盖，retry/fallback 仍必须追加可追溯记录。

**Reversibility:** 一个迭代级至一个 sprint；保留稳定的关联 ID 后，可在不改写原始事件的情况下升级为显式 projection/object。

**Trigger — revisit when:** 首条持久化纵切完成真实 Provider retry、fallback、partial stream、backend restart 和 attempt 级查询，且 Run/Segment/Call 无法清晰解释恢复边界时。

---

<a id="od-eng-mastery-mvp"></a>
## 工程纪律头条与首条纵切强化（grill 2026-07-21）

**Status:** provisional

**VISION landing:** [VISION](./VISION.md) · `V-OPEN-001`、`V-ACC-001`、`V-ACC-003`、`V-ACC-005`、`V-ACC-006`、`V-PROD-001`、`V-PROD-005`、`V-PROD-006`、`V-PROD-007`、`V-DOM-009`、`V-DOM-010`、`V-SEC-007`、`V-SEC-008`、`V-CTRL-001`、`V-CTRL-008`、`V-CTRL-009`、`V-TRANS-008`；术语澄清见 [CONTEXT](../CONTEXT.md) · Traceability vs Memory

**Why deferred:** 2026-07-21 grill 审阅构想（对照 Claude Code / Codex / OpenCode / pi）时确认了一组产品方向决策。这些决策方向清晰，但均未经真实任务验证；按 VISION §1.2「未验证方向不得固化为 stable 契约」，先以 provisional 记录，待首条纵切跑真实 Coding 任务后，按各条 revisit trigger 升级为 VISION revision 或回退。VISION stable 正文与 §11 来源映射表暂不动；升级 stable 时同步映射。

本条目记录 8 个子决策（第 4 条「追溯≠记忆」已落 [CONTEXT](../CONTEXT.md) 术语澄清，此处不重复）；每条独立 placeholder / reversibility / revisit。

### M1. 头条支柱 = 工程纪律优先

- **Current placeholder:** MVP 头条赌注是工程纪律（驾驭工程），透明作为支撑与入口。不否定 V-OPEN-001 的透明三维度，只是 MVP 侧重纪律；README §两大支柱与 VISION §4 措辞需突出纪律头条。
- **Reversibility:** 一个迭代级；README/架构措辞低成本调整。
- **Revisit when:** 至少 3 个真实 Coding 任务验证后，确认纪律 vs 透明哪个更能让用户感知与参考对象的差异；或外部试用反馈表明头条应回到透明。

### M2. 工程闭环形态 = 三段链 Requirement→Change→Verification

- **Current placeholder:** 首条纵切在「最小 Verification 事实」（V-ACC-001 现状）之上，额外要求每个 Task 关联：①Requirement（用户请求 / Task 目标）②Change（文件 diff / commit / Run）③Verification（测试事实），形成可追溯三段。Design / Decision / Work item / Evidence 后置可扩，不锁死六段。
- **Reversibility:** 一个迭代级；关联建模在事件 causation ref + 工程追溯 projection 层，不改领域骨架。
- **Revisit when:** 三段链在真实 bugfix / 小改任务上是否过载；是否需要向上游扩 Design / Decision 或向下游扩 Evidence。

### M3. 纪律硬度 = 软门（可见欠债，不阻塞）

- **Current placeholder:** 缺三段关联时 Run 仍可 `completed`，事件 / 审计标记 `traceability gap`，Owner 可事后补全；不阻塞正常 coding 流。符合 V-PRIN-001「AI 执行、人决策」——Lens 不替人强制，但让缺口透明；纪律违反本身是一个透明事实。
- **Reversibility:** 一个迭代级；gap 标记是可追加事件。
- **Revisit when:** 真实任务上 gap 率是否过高导致纪律形同虚设；是否需要在 Plan 明确要求时提供 opt-in 硬门。

### M4. 自研最小核心工具集（Lens-owned Capability registry 枚举）

- **Current placeholder:** Lens-owned Capability registry 内置一等公民：`read` / `grep` / `glob`（只读）+ `edit` / `write` / `bash`（副作用）+ `apply_patch`（复用 plan-patch 契约）；MCP 作外部扩展。工具的 Call / Result / revision / 脱敏全受 Lens 控制。这是 V-PROD-001「独立 harness」的试金石——填补 permissions §5 与 architecture §3 反复引用却无枚举的「Lens-owned registry」空白。首条纵切只用 deterministic fake 验证特化 Capability 的 operation ID、contract、优先级、工具面限制、registry revision 固定、特化失败不自动 fallback 和 Owner override；真实跨平台 `DeleteFileTool`、回收站/恢复及永久删除语义后置到独立 Capability slice。
- **Resolved refinement:** Lens-owned operation contract 可全局复用；Owner 的优先级映射默认按 Project 隔离，全局 baseline 可被 Project 显式禁用/替换，但 mapping revision 只能由 Owner command 创建，项目文件、Skill、MCP manifest、Provider 和模型只能提供候选。首条纵切只用 deterministic fake 验证该边界。

- **Reversibility:** 一个迭代级；工具实现位于 ModelPort / Capability 边界之后。
- **Revisit when:** 真实 Coding 任务验证工具集是否够用；是否需要补 LSP、undo / 文件回滚、grep 高级模式等。

### M5. 受控 adapter 先行，完整 OS sandbox 后置

- **Current placeholder:** 首条纵切只要求副作用 Capability 经过受控 adapter，明确 cwd、环境变量、输入/输出限制、timeout、AbortSignal、子进程归属、取消升级和 `unknown outcome`；不要求单平台或跨平台完整 OS sandbox、网络级隔离或 force-kill。来自 Agent/LLM 的宿主 Shell 不因通过 approval 就获得隐含信任，必须继续经过显式 Policy 与受控 adapter。
- **Reversibility:** 一个迭代级至季度级；位于 Capability execution adapter 边界。
- **Revisit when:** 真实 Shell/外部进程任务完成 Windows/Linux/macOS 的进程树、网络和取消测试，或桌面威胁模型要求 OS sandbox/强制终止时，再选择平台原语与 fail-closed 策略。

- **Resolved in current grill:** 完整 OS sandbox 不属于当前持久化纵切 DoD；在安全设计完成前，权限文档、纵切文档和实现都不得声称已提供该能力。

### M6. 新增 Progress domain，与 Plan 正交

- **Current placeholder:** 新增轻量 Progress domain：Run 内 Agent 维护的实时 checklist（step: `pending` / `in_progress` / `completed`），用户可见可干预，默认有。与 Plan 正交——Plan = 需审批的工作流契约（重 / 可选，V-SCOPE-004），Progress = 实时进度视图（轻 / 默认）。新增 `progress.*` 事件。
- **Reversibility:** 一个迭代级；独立 domain 可加可去，不影响 Run / Plan 事实。
- **Revisit when:** 真实任务验证用户是否真需要「计划可见」；Progress 与 Plan 语义是否重叠；是否需要跨 Run Progress 聚合。

### M7. 成本经济性 = snapshot 标记 cacheable + cost projection

- **Current placeholder:** Effective Context snapshot 组装时标记静态前缀（system prompt + AGENTS.md 规则链 + Skill 摘要 + 自研工具 schema）为 cacheable；Provider 能力声明含 `cache_support` + price；cost projection 累积 Run / Task 的 token / USD，作为透明支柱的延伸（成本可见）。动态段（Window / Call Result）不 cache。
- **Reversibility:** 一个迭代级；snapshot 与 cache 标记位于 ModelPort / Effective Context 组装边界。
- **Revisit when:** 真实任务测量 cache 命中率与实际节降；价格表维护与多 provider 计费差异方案。

### M8. 注入防护 = 多层（权限层 + 行为层 + 隔离层）

- **Current placeholder:** 在权限层（untrusted material 不自动提升权限，已有）之上加行为层：副作用工具（`bash` / `edit` / `write`）若 payload 引用 untrusted 来源（工具结果 / 文件 / MCP）且含疑似指令，即使 Policy 允许也触发 `ask`；MCP 工具描述投毒检测（digest + 可疑模式）后置。与 sandbox（M5）正交——行为层防劫持，sandbox 限爆炸半径。
- **Reversibility:** 一个迭代级；行为层在 pending 管线内，检测算法 provisional。
- **Revisit when:** 真实任务测量误报 / 漏报率；检测算法从 provisional 升级；MCP 投毒检测从后置提前。

---

<a id="od-decision-delegation"></a>
## 流程层决策权下放试点（grill-questionnaire 2026-07-25）

**Status:** provisional
**VISION landing:** 来源映射（流程层治理事项，不进入产品规范正文；V-PRIN-001 不动）

**Why deferred:** 「AI 绝不做决策」的现状描述与规范原文存在差距（V-PRIN-001 只枚举四类判断权，产品层已有 auto-approve / review LLM 放行判定），下放提案的前提需先修正；决策疲劳根因（低价值题 vs 决策责任本身）采双轨策略未经分流验证；试点的验证标准与期限（Q10 逃生舱）用户定不了——判双向门，**采用推荐项「定量化试点：固定期限 + 指标（升级问人率、事后否决/回退率、误判事件数、主观疲劳前后对比）」，provisional**。试点场域按用户自定义走「其他项目 dogfood，反馈回本项目」，lens-core 本体的治理数据不被试点污染。

**Current placeholder:** 已定的下放设计（W01 各题答案汇总，均为流程层约定，不是产品契约）：

- **双层定位：** 只改流程层（CLAUDE.md / AGENTS.md 铁律措辞、workflow.md §2 分工表、skill 协议）；V-PRIN-001 与产品层放行机制不动；既有「执行层放行」开口（auto-approve、review LLM）显性化，不收紧。
- **机制 = 固定白名单：** 可下放决策类由人显式枚举（首版候选：文件命名、版本号递增、commit message 措辞、格式排版、TODO 条目化、问卷归档操作）；清单外一律问人；AI 无自分类权，对清单外事项只有建议升级权（同构 permissions.md「只能收紧不能放宽」）。
- **清单治理：** 白名单与「永不下放清单」（安全关键代码与配置、合并/发布签字、VISION 修订、权限/Policy 变更、删除类操作）均为治理文件；项目工程启动时初始枚举，随后动态调整；新增/调整决策类 = 显式修订并留痕（防渐进侵蚀）。
- **纪律产物分层：** 内容性决策（ADR 权衡、OD 重访条件、CONTEXT 词条定义）人保留；形式性操作（编号顺延、格式、归档移动、条目化）可下放。
- **留痕：** 每例 AI 自主决策产生显式结构化记录（决策类、依据、可逆性、收回触发条件），按级别落 commit body / TODO.md / 本文件；git history 自然留痕不满足可审计要求。
- **可见性：** 全部 AI 自主决策进可审计队列，人随时可查、不被打断，任务结束 / retro 时回顾（保掌控感的底线设计）。
- **收回：** 单条目收回触发条件（误判率阈值、具体事故信号）+ 整体紧急开关（一键恢复全问人）；承载形态候选为独立 skill（用户自定义）。
- **交互补充（用户自定义）：** AI 可先产出 preview 级精简文档（一要点一行，类 questionnaire），由人审查放行，降低判断成本，并在每阶段一开始给出直观全局感。

**Risk:** ① 误判——重要决策被当简单办掉（主防线：分类权在人；残余风险：人枚举时的遗漏）；② 渐进侵蚀——下放边界无声滑动（主防线：清单治理文件化）；③ 掌控感流失——工件自述的核心价值（主防线：可审计队列）。

**Reversibility:** 双向门；改清单 / 改文件即可收回。但 AI 已自主落盘的决策未必可逆（已 commit、已合并、已被后续决策引用），故留痕与禁区清单必须先于下放范围扩张就位。

**Dogfood round 1（2026-07-25，cpp-games 设计期；压测见 grill-delegate-dogfood-w01）：**

- **关键证据：** delegation-log **0 条**；dogfood 只跑了设计阶段（项目无代码目录），白名单 D1–D6（命名 / commit 措辞 / 格式 / 条目化 / 归档 / 调试代码）在设计期没有出现场景。根因 = **决策面错位**：设计期的判断负担在问卷作答（内容决策，不可下放），白名单覆盖的是实现期决策类——白名单尚未被真正测试。「白名单太保守」降级为实现期验证时一并评估的次要观察项（Q1 冲突澄清结论）。
- **已确认的修订方向（skill 工件修订由人发起）：**
  - 整合形态 = delegate 保持独立 skill，design-Q 写入显式调用契约（触发点、输入输出、定稿时机），不合并。
  - 放权时机 = init 起草可早（工程一开始），**激活统一定在 vision 阶段闸门**（dogfood 已有机验证一次：vision-w01 补充声明用户选「vision 定稿后一并审查」）。
  - 设计期减负主路径 = **preview（强制步骤、与每阶段 W01 同时交付、预答层形态：一要点一行 = 决策点 + AI 默认倾向，人逐行划改即预答，问卷只出分歧 / 被改 / 🤔 项）+ 问卷题量收敛**；preview 规格单源进 design-Q，delegate 只引用。
  - design-Q「探索与验证」增加**环境现实验证**子步骤：只读命令实测工具链 / 依赖版本 / 关键路径，证据写入出题依据（实证：SFML 版本与字体路径迟至 grill 阶段才被迫修订）。
  - 白名单原样保留，待实现期验证；引擎三副本先只改 design-Q，漂移显式记入 grill-Q / retro-Q 的 DESIGN.md，验证后回同步。
  - **下轮度量四项**：每阶段判断轮次数（问卷波数 × 题数）、preview 预答率、delegation-log 条数（实现期）、逃生舱使用率。

**Dogfood round 2（2026-07-27，c-games 设计期 + stage0 实现；压测见 grill-skill-improvements-w01）：**

- **度量四项实测**：① 判断轮次数 = 6 波（vision-w00/w01 + hld-w00 + lld-w00 + grill-design-w01 + retro-w01）；② preview 预答率 ~100%（三阶段 W00 全采纳，W01 仅由动态盲点驱动，vision-w01 出 3 题小波）；③ delegation-log 条数 = **0 + log 文件不存在**（留痕漏执行——见下）；④ 逃生舱使用率 = 0/全部问卷。
- **关键发现（留痕漏执行）**：c-games 有 `games/` 代码（stage0 已实现）、delegation.md 定稿 D1–D7 active，但全项目无 delegation-log.md。即「规范完好、执行失效」——delegate 铁律 4 与 delegation.md 都写了留痕要求，但无机制检查留痕真的发生。处置：补建 log + 可恢复部分事后补录（标注「事后恢复」）；P8「D7 首次实战可行」降级为「初步信号，证据不足」（与未留痕冲突）；delegate 加「log 存在性检查」机制（init 同创空 log + retro/任务结束检查条数，零条目须显式说明「本期无自主决策」）。
- **preview 全采纳（~100%）**：方向观察点——默认值质量高 + 用户真无分歧，还是 rubber-stamp？维持观察（样本不足，多次 design-Q 后评估）。
- **D7 治理创新**：c-games D7（HLD/LLD 框架内有条件下放工程判断）stage0 单点未偏离，但无边界事件（EntityKind 场景未触发）、无留痕证据 → 待 round 3（阶段 4 EntityKind + 留痕数据）后再定性。两 dogfood 项目分化（c-games D7 / cpp-games 无）接受，per-project 是设计意图。
- **已确认的 skill 修订方向（工件修订由人发起）**：M1（design-Q 环境验证强化为「凡外部依赖必实测编译链接 + init 最小程序」）、M2（grill-Q GRILL-SKELETON D7 补「绿地模式：转工件内部一致性」）、M3（retro-Q 五源补「非 git：git log 跳过并注明」）、M4（delegate 模板加 D7 候选行默认不启用 + DESIGN.md 记 c-games 案例）、M5（grill-Q DESIGN.md 补 Q15 内部一致性案例）、Q8（delegate log 存在性检查）、Q10（grill-Q/retro-Q/delegate 三方漂移声明更新为 W00 语义）。

**Revisit when:** ① 实现期（coding）dogfood——白名单的真实考场，连同修订后 skill 的下轮设计期 dogfood，按度量四项评估；② 任一单条目收回触发条件被击中；③ 数据足以回答「流程层经验是否反哺 Lens 产品的 Owner 决策下放设计」（对接 od-model-presets 类条目 revisit）。三者任一发生前，不把下放固化进 VISION 或铁律正文。
