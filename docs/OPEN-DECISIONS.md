# Open Decisions

这里记录尚未足够确定、但已经通过降风险协议安全推迟的事项。每项必须说明推迟原因、当前可逆 placeholder、可逆性和具体重访触发条件。

## 测试框架 — 首版采用哪个 runner？

**Status:** deferred

**Why deferred:** knowledge gap；当前没有运行时代码，测试组织方式会受模块边界、SQLite adapter 和 Node/Bun 兼容行为影响。

**Current placeholder:** 核心测试通过 adapter 隔离具体 runner；Node 与 Bun 都必须可验证。工具链文档暂不承诺 Vitest、Node test runner 或 Bun test。

**Reversibility:** 数小时至数天；首个 vertical slice 前没有 runner-specific 测试资产。

**Trigger — revisit when:** 第一个 vertical slice 建立测试目录和 CI 时，比较 Vitest、Node 内置 test runner 与 Bun test 的跨 runtime 行为。

## HTTP route 形态 — typed 入口还是资源型路由？

**Status:** deferred

**Why deferred:** can't anticipate；两种路由形态都能承载控制能力，过早锁定会把尚不存在的前端接入偏好写进 adapter。

**Current placeholder:** service 层固定 typed Command/Query/event contract，HTTP adapter 保持可替换；首版使用 HTTP＋SSE，不在领域模型中绑定 REST 资源路由或单一 `/commands` 路径。

**Reversibility:** 数天；service contract 已与 HTTP route 解耦，OpenAPI 初稿前可替换 adapter mapping。

**Trigger — revisit when:** OpenAPI 3.1 初稿和第一个前端 consumer 出现后，用实际查询、revision 和事件订阅复杂度评估。

## WebSocket adapter — 何时需要双向长连接？

**Status:** deferred

**Why deferred:** can't anticipate；当前没有前端 consumer 或连接数据证明 SSE 无法满足首版事件与控制需求。

**Current placeholder:** 首版使用 HTTP Command/Query＋SSE；未来 WebSocket 复用相同 event、cursor 和 command contract。

**Reversibility:** 一个 sprint；领域 contract 已与 transport adapter 解耦。

**Trigger — revisit when:** 首个前端需要双向长连接，或 SSE 无法满足交互、连接成本或网络环境要求。

## Wait cardinality — 同一个 Run 是否允许多个 active Wait？

**Status:** deferred

**Why deferred:** knowledge gap；需要先研究 OpenCode 与 Codex 对并行 tool call、审批队列、部分批准和拒绝传播的实际实现，当前没有足够依据决定首版是否值得承担多 Wait 状态复杂度。

**Current placeholder:** `waiting-list` 从首版起返回集合，但运行时暂时限制每个 Run 同时最多一个 active Wait；LLM 产生多个待批调用时先串行处理，不固化多 Wait 的持久化和恢复语义。

**Reversibility:** 约一个 sprint；查询 contract 无需改变，但要扩展 Wait 投影、Agent 恢复条件、部分解决和失效规则。

**Trigger — revisit when:** 实现首个支持并行 tool call 的 provider adapter 或 approval projection 前，对照 OpenCode 与 Codex 源码/行为完成 spike，并用“部分批准、部分拒绝、断线恢复”场景作决定。

## SQLite encryption — 如何实现可迁移整库加密与运行时密钥保护？

**Status:** deferred

**Why deferred:** knowledge gap；整库加密库、Node/Bun/三平台兼容、KDF、GUI 解锁通道、key-file 处理、运行时安全内存、轮换和备份共同构成安全边界，当前没有足够实现与审计依据。纯软件也不能承诺抵抗管理员、内核或完整进程内存读取。

**Current placeholder:** 只定义 `StorageEncryptionProvider` capability boundary 和版本 metadata，唯一实现为 `unencrypted`；任何启用加密的请求都稳定返回 `not_implemented`。Provisional 目标是用户可选、可迁移、Lens 不持久保存密钥，候选输入为口令或外部 key 文件，解锁材料不进入 HTTP、事件、日志或 Effective Context。

**Reversibility:** 一个 sprint；当前没有加密数据格式或公开 unlock contract，仍可在安全 spike 后替换 provider interface 与启动流程。

**Trigger — revisit when:** 开始首个加密 storage vertical slice 前，完成人工安全设计审查，并验证候选方案在 Node、Bun、Windows、Linux、macOS 上对主库、WAL、临时文件、备份、迁移、轮换和内存清理的行为；在此之前不得宣称支持加密。

## Event schema evolution — 第二版事件如何兼容既有历史？

**Status:** deferred

**Why deferred:** can't anticipate；项目尚无运行代码或持久历史，也没有任何 eventType 的第二版 schema，当前无法用真实变化评估 upcaster、迁移或多版本读取成本。

**Current placeholder:** event envelope 保留 schemaVersion，并预留 `EventUpcaster` compatibility boundary；当前每种 eventType 只支持现行版本。未知版本明确失败并保留原始 bytes，不猜测解析、不改写 payload，也不承诺跨版本 projection 重建。

**Reversibility:** 数天至一个 sprint；在产生第二版 schema 或发布包含持久历史的版本前，接口与策略仍可调整。

**Trigger — revisit when:** 任一 eventType 首次需要 schemaVersion 2，或准备发布首个必须跨版本读取既有事件库的版本时，用真实 schema diff 决定并测试兼容策略。

## Local process threat model — Lens 应防哪些本地进程？

**Status:** deferred

**Why deferred:** knowledge gap；尚未确定首版只防恶意网页、还要隔离其他 OS 用户，还是需要防同一用户下的不可信进程。不同边界分别需要 Host/Origin、Client credential/ACL IPC、独立服务账户或外部信任根，复杂度差异很大。

**Current placeholder:** 预留 `LocalSecurityMode` boundary，当前模式固定为 `trusted-local`：loopback 免认证，Host/Origin/CORS 只降低网页攻击，所有能连接本机端口的进程都视为完整 Owner。文档和 UI 不得声称能够防恶意本地进程；Task Persistent Reveal 也继承这一边界。

**Reversibility:** 约一个 sprint；当前没有运行代码或已发布 Client credential contract，在实现 listener 前仍可改为 authenticated local 或 ACL IPC。

**Trigger — revisit when:** 实现首个 loopback control listener、GUI launcher 或 Task Persistent Reveal vertical slice 前，完成桌面威胁建模，至少覆盖恶意网页、其他 OS 用户、同用户进程、调试器/管理员四类攻击者。
