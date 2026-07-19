# Open Decisions

这里记录尚未足够确定、但已经通过降风险协议安全推迟的事项。每项都必须有当前 placeholder、风险、可逆性和重访触发条件。

## 测试框架

**Status:** open

**Current placeholder:** 核心测试通过 adapter 隔离具体 runner；Node 与 Bun 都必须可验证。工具链文档暂不承诺 Vitest、Node test runner 或 Bun test。

**Why deferred:** 当前没有运行时代码，测试组织方式会受模块边界和存储实现影响。

**Revisit when:** 第一个 vertical slice 建立测试目录和 CI 时，比较 Vitest、Node 内置 test runner 与 Bun test 的跨 runtime 行为。

## HTTP route 形态

**Status:** open

**Current placeholder:** service 层固定 typed Command/Query/event contract，HTTP adapter 保持可替换；首版使用 HTTP＋SSE，不在领域模型中绑定 REST 资源路由或单一 `/commands` 路径。

**Why deferred:** 两种路由形态都能承载控制能力，过早锁定会把前端接入偏好写进核心。

**Revisit when:** OpenAPI 3.1 初稿和第一个前端 consumer 出现后，用实际查询、修订和事件订阅复杂度评估。

## RSA 外部认证的防重放机制

**Status:** open

**Current placeholder:** 外部绑定必须认证，不允许匿名；认证可以使用预定义 token 或 RSA。默认 loopback，外部绑定显式开启。明文 HTTP 若配置必须在 UI 与 backend logs 警告。

**Why deferred:** 逐请求签名（timestamp/nonce）与 SSH 式短期会话各有复杂度；需要结合代理部署、客户端数量和密钥管理验证。

**Risk:** 不能允许可重放的控制请求，尤其是中断、修改配置和 call replay。

**Revisit when:** 外部绑定进入实现前完成安全 spike；在选定机制前不得开放匿名或无重放防护的外部控制。

## WebSocket adapter

**Status:** deferred

**Current placeholder:** 首版使用 HTTP Command/Query＋SSE；未来 WebSocket 复用相同 event、cursor 和 command contract。

**Revisit when:** 首个前端需要双向长连接，或 SSE 无法满足交互和连接成本要求。
