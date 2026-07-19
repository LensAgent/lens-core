# Open Decisions

Grilling 期间因为暂时无法自信地敲定而**推迟或临时决定**的事项——用户存在知识缺口、经验缺口,或当下无法预判,于是**降风险**而非强行拍板。这些都是 *open* 的:总有一天需要真答案。

这份文件是让"推迟"变安全的闹钟。没有它,"以后再说"会悄悄变成"从没决定,而现在已固化进设计"。

---

## 透明性的「头条含义」 — 我们的「向用户透明」到底要让用户多看到什么？

**Status:** provisional
**Why deferred:** 经验缺口 + 无法预判。Claude Code / opencode 已暴露工具调用与扩展思考,三种候选角度(信息流可见 / 执行前请示 / 决策可审计可回滚)的相对价值,需要原型后用真实编程任务验证才能判断哪个对用户"最痛"。现在选等于盲猜。
**Current placeholder:** 把「透明」作为**多层原则**写入 README 与架构,不锁定单一头条特性。领先假设 = **信息流可见**(最贴合参考文档「以信息为核心」的中心论点,且竞品覆盖最弱、最可防御)。架构上预留三条透明维度的接入点(input 可见 / pre-action 请示 / post-action 审计),启动阶段不做任何一条的深度实现。
**Reversibility:** 一个迭代级。README 文字、架构接入点都廉价可改;只要还没在某个头条特性上投入大量实现成本,切换领先假设的成本极低。
**Trigger — revisit when:** 出现金牌信号之一 ——(1)完成 walking skeleton 后,用 ≥3 个真实编程任务跑一遍,观察哪种透明维度引发用户最强的"啊原来 AI 是这么想的"反应;(2)收到第一个外部试用者反馈;(3)需要写对外宣传文案 / 落地页时,必须钉死一个头条卖点。**注**:「驾驭工程 / 软件层软件工程」作为**上位框架候选**,与三个透明维度并列评估(见 [CONTEXT.md](../CONTEXT.md))——它可能是比单一透明维度更锐利的头条。

---

## 项目姿态 — Lens 是全量开源、open core 还是私有内部?

**Status:** deferred
**Why deferred:** 无法预判 + 经验缺口。是否商业化、是否接受外部贡献,当前没有足够信息判断;三种姿态(全量开源 / open core / 私有内部)对 README 口吻、PR 文化和仓库公开策略的影响是结构性的,但**在零代码、零外部用户的启动阶段,这是纯粹的双向门**——改主意成本几乎为零。
**Current placeholder:** 整个 Lens 产品采用 MIT 开源协议,但这不等同于已经决定公开方式、外部贡献政策或商业模式;README / PR 文化 / CONTRIBUTING / issue 模板继续保持中性,待项目姿态明确后再定。
**Reversibility:** 小时级到一个迭代(改 README 口吻、补 CONTRIBUTING / issue 模板、调整仓库公开策略)。
**Trigger — revisit when:** 出现金牌信号之一 ——(1)是否商业化的意图明确;(2)准备首次对外公开(发 GitHub、写落地页、邀外部试用);(3)接受第一个外部贡献者前必须定项目姿态和贡献政策。

---

## Phase 0 Harness — 无限循环保护是否进入产品行为？

**Status:** deferred
**Why deferred:** 当前阶段目标是验证错误恢复代码质量,尚无真实模型和运行任务数据判断最大轮次、重复错误熔断或资源上限；强行选择会把实验性策略固化进核心行为。
**Current placeholder:** 不设置最大轮次或默认 timeout；保留协作式 cancel 和 `AbortSignal`，客户端可主动结束 Run。
**Reversibility:** 小时级；增加计数器和策略配置不要求改变 Phase 0 事件基本形状。
**Trigger — revisit when:** 接入第一个真实模型、出现持续工具调用导致实际资源风险、或准备把 Harness 用于长时间真实编程任务时。

---

## Phase 0 Harness — 多工具调用采用顺序还是并行？

**Status:** deferred
**Why deferred:** Phase 0 仅需验证单工具调用闭环，当前无法预判 provider 是否返回多个调用，以及工具是否存在副作用和依赖关系。
**Current placeholder:** 每个模型响应最多一个工具调用；多个调用作为 `MODEL_RESPONSE_INVALID` 反馈模型，不执行任何调用。
**Reversibility:** 一个迭代级；内部 `ModelResult` 和事件 envelope 已为后续扩展保留位置。
**Trigger — revisit when:** 接入真实 provider 返回多个工具调用，或真实任务明确需要顺序/并行工具编排时。

---

## Phase 0 Harness — 真实模型与 provider adapter 选什么？

**Status:** deferred
**Why deferred:** 当前没有 provider、凭据和真实任务数据，无法判断 adapter SDK、原始响应解析和模型协议兼容性的长期取舍。
**Current placeholder:** Harness 只依赖 typed `ModelPort`；Phase 0 使用 fake model/adapter 覆盖 `turn`、`invalid` 和 `unavailable`。
**Reversibility:** 一个迭代级；provider 实现位于 ModelPort 边界之后，不改变 Harness 状态机。
**Trigger — revisit when:** 选择第一个真实模型 provider，或开始使用真实编程任务验证 Harness 时。

---

## Phase 0 Harness — 工具 timeout 与强制终止策略是什么？

**Status:** deferred
**Why deferred:** 当前只有 deterministic tool 和 fake tool，无法预判文件、进程、网络工具的执行时间、可取消性和跨平台终止行为。
**Current placeholder:** 工具执行支持 `AbortSignal`，不设置默认 timeout，不强杀不响应取消的任务。
**Reversibility:** 一个迭代级至季度级，取决于首个有副作用工具的执行模型。
**Trigger — revisit when:** 接入第一个可能阻塞的真实工具，或协作式 cancel 无法满足资源回收要求时。

---

## Phase 0 Harness — Run 历史是否需要持久化？

**Status:** deferred
**Why deferred:** Phase 0 只验证事件产生、回放和 HTTP history，尚无重启恢复、多实例部署或历史保留周期的实际需求。
**Current placeholder:** 使用进程内 EventStore；支持运行期间 history/SSE replay，server 重启后历史丢失。
**Reversibility:** 一个迭代级至季度级；EventStore 已作为边界抽象，后续可替换文件或数据库实现。
**Trigger — revisit when:** 需要跨 server 重启读取历史、运行多实例、或外部用户要求长期审计记录时。

---

## Phase 0 Harness — 是否需要双向 transport？

**Status:** provisional
**Why deferred:** Phase 0 客户端只发送 HTTP 命令/查询，事件由 server 单向流出；尚无执行中审批、Context 修改或暂停/恢复的真实交互需求。
**Current placeholder:** 使用 HTTP + SSE；HTTP 负责 create/status/history/cancel，SSE 负责事件回放和直播。
**Reversibility:** 一个迭代级至季度级；transport ADR 已记录当前取舍和边界。
**Trigger — revisit when:** 客户端需要在同一 Run 内高频发送交互控制，或 HTTP 命令 + SSE 无法满足状态同步与延迟要求时。

---

## Phase 0 Harness — Server 是否允许远程访问？

**Status:** deferred
**Why deferred:** Server 持有模型和工具执行权，当前没有认证、授权和远程部署方案；开放 host 会扩大执行面。
**Current placeholder:** 默认只绑定 loopback，不做认证；Phase 0 不提供 CORS 或远程访问承诺。
**Reversibility:** 小时级至一个迭代；增加认证前必须重新审查工具权限和部署边界。
**Trigger — revisit when:** 前端需要跨设备连接、server 需要非 loopback 绑定、或首次设计远程部署时。

---

## 产品级 TypeScript 工具链 — Node/Bun 与发布基线最终如何固化？

**Status:** provisional
**Why deferred:** Phase 0 只需要一个稳定、可替换的开发基线，当前没有足够实现和跨平台 CI 经验判断产品级 runtime、打包和测试方案。
**Current placeholder:** Phase 0 使用 Node.js LTS、pnpm、ESM、tsc/tsx、Vitest、Ajv Draft-07 和 UUIDv7；核心保持 runtime-independent。
**Reversibility:** 一个迭代级至季度级；Phase 0 server adapter 与核心接口分离。
**Trigger — revisit when:** 需要正式发布、完成 Windows/Linux/macOS CI、加入 Bun adapter，或工具链成为多个前端/服务的共享约束时。

---

## Phase 0 Conversation — Conversation API 的公开形状是什么？

**Status:** deferred
**Why deferred:** 无法预判 + 经验缺口。当前没有前端连续对话、Conversation 列表或跨 Run 操作的真实需求，提前设计资源、权限和历史接口会把未来产品模型固化得过早。
**Current placeholder:** Conversation（对话）作为未来用户级容器，可包含多个 Run；一个 Run 最多属于一个 Conversation。Phase 0 完全不暴露 `conversationId`、Conversation endpoint 或 Conversation history，所有 API 保持 run-scoped。
**Reversibility:** 一个迭代级；新增资源和 endpoint 不要求改变既有 Run API。
**Trigger — revisit when:** webui、tui 或其他客户端需要“继续某段对话”、展示 Conversation 历史，或需要对多个 Run 做统一操作时。

---

## Phase 0 Conversation — 跨 Run Context 如何显式选择？

**Status:** deferred
**Why deferred:** 无法预判。尚无真实任务数据说明用户需要自动继承哪些历史、如何截断 Context，或是否需要用户编辑和确认继承范围。
**Current placeholder:** 不同 Run 默认不共享 transcript 或 Context；未来若需要连续上下文，采用显式 Context 选择或 snapshot，不默认自动继承前序 Run。
**Reversibility:** 一个迭代级至季度级；Context 选择可以作为 Conversation API 的增量能力加入。
**Trigger — revisit when:** 真实客户端出现跨 Run 继续工作流的需求，或连续任务测试表明 Run 隔离导致明显重复输入和上下文丢失时。
