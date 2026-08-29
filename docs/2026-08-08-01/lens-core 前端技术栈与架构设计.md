# lens-core 前端技术栈与架构设计

> **历史设计快照，不是当前规范。** 快照日期：2026-08-07。适用基线：文中列出的当时 Architecture、contracts 和 HTTP Route 工作树；未记录可复核 commit。平台、Route 和客户端建议可能已过时，不得覆盖当前 Level 1/2/3。分类规则见 [文档生命周期](../DOCUMENT-LIFECYCLE.md)。

> 设计日期：2026-08-07
> 性质：纯设计文档。未修改代码、未安装依赖、未运行构建/测试。
> 依据：AGENTS.md、CONTEXT.md、README.md；Level 2 架构（行为与不变量，优先级最高）；Level 3 的 01（运行时与 Port 边界）、02（HTTP 与 Access）、02A（全部 Route 契约）、07（错误、事件与监控）；`packages/contracts/src`（wire 类型）；`apps/server/src/http/server.ts`（实际路由注册）。
> 标注约定：**已确认**（02/02A/07/contracts/server.ts 原文可查）；**推测**（设计推断或需动态验证）。

---

## 一页摘要

- **推荐组合（一句话）**：React 19 + Vite + TanStack Query/Zustand（WebUI/GUI 共用）+ Tauri 2（GUI 容器与 Android APK）+ Ink（TUI，同为 React 系），pnpm workspace 单仓库，**全部形态共用一套 TypeScript 基础（contracts-types + api-client + domain 状态逻辑）**。
- **三平台覆盖结论**：macOS 与 Linux 上 WebUI/GUI/TUI 三个形态均为一等公民；Android 的**统一一等产物是 GUI 形态的 Tauri 2 APK**（复用同一 Web 前端），WebUI 以 PWA 作为浏览器通道（一等），TUI 在 Android 明确走 Termux（可用/试验性，不作为发布产物）。
- **主要风险数**：8 项（R1-R8，见第三步）；另列 4 项后端契约现状衔接点（C1-C4），前端实现需按"待运行验证"兼容而非臆断。
- **性能目标（用户定义）**：WebUI/TUI 全程 60fps，GUI 的 API 交互部分 60fps、过渡动画与滚动等与 React/API 无关部分最高 240fps。已按"双轨渲染"落实到 4.6：数据轨 60fps 上限、合成轨 240fps（不经 React），并给出平台上限与降级策略。

---

## 第一步：API 形态摘要（对前端有约束的事实）

### 1.1 传输与网络

| 事实 | 证据 | 标注 |
|---|---|---|
| 默认监听 `127.0.0.1:4317`，`host` 可配 loopback/LAN/通配，HTTP 与 HTTPS 都允许 | 02:9-25；`config/lens.jsonc:2` | 已确认 |
| TLS 默认关闭；`tls.enabled/certFile/keyFile` 配置；启用时不得静默回退 HTTP | 02:17-21, 27；server.ts:108 | 已确认 |
| `/health/live`、`/health/ready` 是无白名单探针：不解析客户端标识、不检查 pair、不创建 TrustedIngress | 02:145；server.ts:127（以 `/api/v1/` 过滤）、160-186 | 已确认 |
| health-only 启动阶段，非 health 路径直接返回 503 阻断码（`STARTUP_PENDING` 等） | 02:147；server.ts:115-125, 700-709 | 已确认 |
| 普通请求体上限 4 MiB；`PUT/validate /config` 的 `content` 上限 2 MiB | 02A:13；server.ts:107, 211, 218 | 已确认（注意：实现为字符数上限，超限错误码行为见 C1） |
| Server 不签发 Token、不创建 Session；每个请求重新检查 pair 白名单 | 02:126；Level 2:136 | 已确认 |

### 1.2 客户端标识（三端身份模型的核心）

| 事实 | 证据 | 标注 |
|---|---|---|
| 每个 `/api/v1/*` 请求必须带 `X-Lens-Client-Kind`；native 还要 `X-Lens-Client-Mac` + `X-Lens-Hardware-Id`，browser 要 `X-Lens-Browser-Fingerprint` | 02:33-54；client-identity.ts:58-84；server.ts:127-137 | 已确认 |
| `X-Lens-Hardware-Id`/指纹 UTF-8 ≤1024 byte，超限 400 `CLIENT_ID_INVALID`；MAC 只接受可规范化为 6 octet 的值 | 02:54；client-identity.ts:34-47 | 已确认 |
| `client_id = "sha256:" + hex(sha256(payload))`；payload 为 `lens-client-id-v1\nkind=...` 行格式，标识先 `trim_ascii_ows` 再 base64url(utf8) | 02:60-70；client-identity.ts:54-56, 71-72, 80-81 | 已确认 |
| 浏览器指纹算法属于客户端合同（不透明字符串）；Server 不做 Unicode normalization，不改内部字符 | 02:52, 72 | 已确认 |
| 未知客户端首次请求：Server 串行追加 `isVerified=false` 记录后返回 403 `CLIENT_UNVERIFIED`；用户手动编辑 `config/pair.json` 把 `isVerified` 改为 `true`，热加载后下一请求通过 | 02:102-120；pair-store.ts:76-87, 119-133；README.md"开发与运行"段 | 已确认 |
| pair 文件上限 1 MiB / 4096 条；达到上限返回 503 `PAIR_FILE_CAPACITY`；pair 无跨进程锁/CAS，UI 必须提示"等未知记录出现后再改 isVerified" | 02:100, 114；pair-store.ts:25-26, 131-133 | 已确认 |
| UI/文档不得把白名单描述为强认证 | Level 2:156 | 已确认 |

### 1.3 通用契约

| 事实 | 证据 | 标注 |
|---|---|---|
| 成功 `{data, correlation_id}`；错误 `{error:{code,message,retryable,details}, correlation_id}` | 02A:152-164；server.ts:757-759, 871-879 | 已确认 |
| 字段 snake_case；`*_at`/`purge_after`/`generated_at` 用 UTC RFC3339（`Z$`）；`state_revision`/`metadata_revision` 为无前导零规范十进制 | 02A:140, 144；02A:36-39 | 已确认 |
| 所有 `Type.Object` 拒绝未知字段（`additionalProperties=false`）；`Type.Optional` 不接受显式 `null` 当缺失 | 02A:23；server.ts:41, 51 等 | 已确认 |
| 可变对象用自身 `revision` 做 CAS；`expected_revision` 失配返回 409 `REVISION_CONFLICT`；`state_revision` 不能替代对象 revision | 02A:16, 205（expected_revision 规则）；server.ts:60-63（ExpectedRevisionBody）；07:144 | 已确认 |
| `Idempotency-Key`：1-128 ASCII `[A-Za-z0-9._:-]`；**仅** Message 与 Direct Call 必填；缺失 428，非法 400，内容冲突 409 | 02A:19；server.ts:886-896, 311, 617；Level 2:357 | 已确认（428 触发顺序的现状见 C2） |
| 分页：`limit/cursor`；cursor 为 base64url ≤4096，绑定 Route 与过滤条件；集合 revision 变化返回 409 `PAGE_REVISION_CONFLICT`，客户端须从第一页重读 | 02A:196-200, 286, 305；server.ts:42-46, 775-823；Level 2:672 | 已确认 |
| `limit` 上限 `min(500, snapshot.pageSizeMax)`，默认 `snapshot.pageSizeDefault`（配置 100/500；02A:270 缺省 `limit=100`） | server.ts:783-790；`config/lens.jsonc:28`；02A:270 | 已确认 |
| 失败场景有稳定错误码全集（errors.ts 77 个），`retryable` 由服务端声明 | contracts/src/errors.ts；07:26-132 | 已确认 |

### 1.4 实时通道（SSE）

| 事实 | 证据 | 标注 |
|---|---|---|
| `GET /api/v1/events` 返回 `text/event-stream; charset=utf-8`，含 `Cache-Control: no-cache`、`X-Accel-Buffering: no`，无 Content-Length、不压缩 | 02:222；server.ts:906-911 | 已确认 |
| 事件只有 4 个 kind：`stream.delta` / `entity.changed` / `attention.required` / `runtime.notice` | 07:148-189；packages/contracts/src/events.ts | 已确认 |
| wire envelope：`instance_epoch`、`subscription_id`、`sequence`、`state_revision`、`metadata_revision` | events.ts `RuntimeEventEnvelope`；07:161-164 | 已确认 |
| 握手固定顺序：先订阅并缓冲 → `subscription.ready` 为 sequence 1 → 客户端再读 `/api/v1/snapshot` → 幂等处理缓冲事件 | 02:243-258；event-bus.ts:87-117；Level 2:691 | 已确认 |
| `Last-Event-ID` 只用于诊断，**不触发回放**；RuntimeEvent 不持久化、不补发 | 02:222；02A:610；07:269 | 已确认 |
| 断线/漏失检测：sequence gap、`state_revision` gap、`metadata_revision` 前进、摘要变化、epoch 变化 → 丢弃增量、清分页缓存、重新完整握手 | 02:270-280；Level 2:693 | 已确认 |
| 心跳携带两个 revision 与三个摘要（`config_digest`/`pair_digest`/`runtime_contract_digest`）；缓冲达上限（配置 1024 条/1 MiB）发送 `snapshot_required` 后关闭 | 07:283, 285；event-bus.ts:58-70, 147-160；`config/lens.jsonc`（`sse` 段） | 已确认 |
| pair 热加载吊销客户端时立即关闭其全部订阅 | 02:122；launch.ts:95-102；event-bus.ts:119-125 | 已确认 |
| `stream.delta` 可丢失，不推进 `state_revision`；`entity.changed` 只带 `changes[].read_route` 等引用，不携带补丁 | 07:207, 227, 231；domain.ts:59-86 | 已确认 |

### 1.5 特殊端点

| 事实 | 证据 | 标注 |
|---|---|---|
| Artifact 下载是 SSE 之外唯一非 Envelope 例外：200 完整 / 206 单区间 / 416 `RANGE_NOT_SATISFIABLE`；带 `Accept-Ranges: bytes` 与带引号 `ETag="sha256"` | 02A:1021；server.ts:656-682 | 已确认 |
| `POST .../context/compact` 是**同步阻塞**操作，失败返回 502 `COMPACTION_FAILED` | 02A:1035；server.ts:573-582；agent/runtime.ts:198-200 | 已确认 |
| `GET /api/v1/snapshot` 达实体上限返回 413 `SNAPSHOT_TOO_LARGE`，客户端须先归档 Task 再重读 | 02A:606；store.ts:3930-3933；07:142 | 已确认 |
| 终态历史必须走对象/分页 Route，Snapshot 不能替代 | 07:140；Level 2:672 | 已确认 |

---

## 第二步：候选组合对比

### 2.1 四组候选（含补充路线）

| 组 | WebUI 框架 | GUI 容器 | TUI 技术 | 状态管理 | 构建工具 | Monorepo |
|---|---|---|---|---|---|---|
| **A（推荐）** | React 19 | Tauri 2（Rust shell，官方 Android 支持） | Ink 5（React 渲染） | TanStack Query（server state）+ Zustand（UI state） | Vite（web/gui）+ tsup（packages）+ tsc（tui） | pnpm workspace |
| B | Vue 3 | Electron（重壳） | Ink 5（React 系 → 与 Vue 双框架） | Pinia + TanStack Vue Query | Vite | pnpm workspace |
| C | Svelte 5 | 纯 Web/PWA（无桌面壳） | Rust ratatui（第二语言） | Svelte 5 runes + 自研 | Vite + cargo | pnpm + cargo workspace |
| D（补充） | SolidJS | Tauri 2 | Ink 5（React 系 → 与 Solid 双框架） | Solid Signals + TanStack Solid Query | Vite | pnpm workspace |

D 路线的定位：比 A 包体更小、细粒度响应式（SSE `stream.delta` 更新开销更低），但 Solid 生态（组件库、PWA 插件、教程）显著小于 React，且 TUI 仍要引入 React 系的 Ink，形成双渲染模型。**不如 A** 的原因：单一小团队维护时，React 全家桶（Ink 同源、TanStack Query 成熟、Tauri 示例最多）的"一处学会三端复用"价值高于包体差异（本地应用对几百 KB 不敏感）。

### 2.2 对比表

| 维度 | A: React+Tauri2+Ink | B: Vue+Electron+Ink | C: Svelte+PWA+Rust TUI | D: Solid+Tauri2+Ink |
|---|---|---|---|---|
| 代码复用率（三端共享 TS 层） | **高**：Web/GUI 同一 React 源码，TUI 共享 hooks/domain | 中：Web/GUI 共享，TUI 与 Web 不同框架 | 低：TUI 用 Rust，无组件级共享 | 中：同 B，TUI 异框架 |
| 三平台覆盖 | macOS/Linux 三形态；Android=Tauri APK+PWA | macOS/Linux 三形态；Android=PWA/Capacitor（Electron 不支持移动） | macOS/Linux WebUI+TUI；Android 仅 PWA | macOS/Linux 三形态；Android=Tauri APK+PWA |
| 包体/内存 | 中（WebView + React ~1-2 MB 级） | **重**（Electron 100+ MB，Chromium 常驻） | **最轻**（无桌面壳；TUI 为单二进制） | 中（同 A） |
| 启动性能 | 快（系统 WebView 复用） | 慢（起 Chromium） | 最快 | 快（同 A） |
| 开发维护成本 | 低：单一 TS 栈，Rust 仅薄壳 | 中：双前端框架 + Electron 打包复杂 | 高：双语言双 CI | 中：双前端模型 |
| 生态成熟度 | **高**（React/Tauri/Ink/TanStack 均成熟） | 高（Vue/Electron 成熟，Ink 次之） | 中（Svelte 成熟；ratatui 成熟但生态独立） | 中（Solid 生态偏小） |
| 学习成本 | 中（React + 少量 Rust） | 中（Vue + Electron） | 高（Svelte + Rust） | 中（Solid + 少量 Rust） |
| 与 lens-core 契合度（SSE/本地回环/设备白名单） | **高**：Tauri 提供 native 标识（MAC/hardware_id）与 keyring；fetch 流式 SSE 三端统一 | 中：Electron 也提供 native 能力，但移动端缺失 | 中低：PWA 无法稳定提供 MAC/native 标识（只能 browser 指纹） | 高：同 A，但 TUI 仍需 Ink |

结论：**A 在"三端复用、单栈维护、Android 覆盖、本地 API 信任边界"四个本项目最关键维度上全面占优**；B 的唯一优势是 Electron 生态更老牌但换来包体与移动端缺失；C 的包体优势对本地应用不构成决定性因素，却引入第二语言与复用断裂；D 是 A 的轻量变体，生态不足以抵消收益。

---

## 第三步：推荐方案与理由

**明确推荐：候选 A —— React 19 + Vite + TanStack Query/Zustand + Tauri 2 + Ink，pnpm workspace 单仓库。**

### 3.1 理由（落到本项目）

1. **本地 API 的信任边界要求 native 标识**：GUI/TUI 作为原生客户端必须稳定携带 `X-Lens-Client-Mac` 与 `X-Lens-Hardware-Id`（02:33-43；Level 2:129-132）。Tauri 2 的 Rust shell 可以只做三件事：读取系统标识、经 keyring 持久化 hardware_id、承载 updater；业务逻辑全部留在共享 TS 层。Electron（B）也能做，但移动端缺失；纯 PWA（C）无法稳定提供 MAC/native 标识，只能退回 browser 指纹（02:52），且浏览器指纹稳定性与隐私性都弱于原生标识。
2. **三形态复用是硬约束**：用户要求"WebUI、TUI、GUI 共用同一套 Web 技术基础"。Ink 是 React 渲染器，因此 A 的 TUI 与 Web/GUI 共享 React hooks、domain store、api-client，仅渲染目标不同；B/D 的 TUI（Ink）与 Web 框架（Vue/Solid）构成双渲染模型，共享面变小；C 的 TUI 直接用 Rust，共享面只剩 API 协议。
3. **单人/小团队维护成本**：全栈只有 TypeScript 一种业务语言；Rust 限制在 `src-tauri` 薄壳（系统信息、keyring、updater），并有 Tauri 官方模板约束；pnpm workspace 与 lens-core 根 `package.json` 的 `packageManager: pnpm@11.16.0` 一致（已确认）。
4. **Android 覆盖策略明确**：Tauri 2 官方支持 Android（WebView 容器），同一 React 前端打包为 APK，是 Android 上的一等产物；WebUI 同时以 PWA 发布（`/health/live` 探针 + 同源反代见第六步），覆盖浏览器场景；TUI 在 Android 明确走 Termux（Node 24 + Ink），标注为可用/试验性而非发布产物（README.md 声明首发目标仅为 Windows/Linux，Node ≥24；Termux 可行性为推测，见 R4）。
5. **SSE 与长连接需求**：API 以 SSE 为唯一实时通道（02 第 8 节；07 第 4-5 节）。React 侧用 TanStack Query 的缓存失效模型对接 `entity.changed`（按 `read_route` 失效），Zustand 承载流式 `stream.delta` 与 UI 瞬态；SSE 客户端用 fetch + ReadableStream 解析（而不是浏览器 EventSource），因为**每个请求都要带自定义 `X-Lens-*` 头**（02:33；EventSource 不支持自定义头，已确认），三端可共用同一实现。
6. **发布与更新**：GUI 走 Tauri updater（macOS/Linux）；Android APK 走签名包 + 商店/侧载；PWA 走 service worker 版本更新；TUI 走 npm 包或独立可执行。三端发布链路彼此独立但都围绕同一 `packages/api-client` 版本号。

### 3.2 主要风险与可接受的取舍

| # | 风险 | 说明 | 缓解/取舍 |
|---|---|---|---|
| R1 | Tauri WebView 平台差异 | macOS WKWebView / Linux WebKitGTK / Android WebView 对 CSS、fetch 流式 SSE 的差异 | api-client 抽象传输层 + 平台冒烟矩阵（每发布跑三平台健康/SSE 握手自检） |
| R2 | Ink 生态较小 | 复杂 TUI（表格滚动、鼠标、真彩色）需自建组件 | 接受：TUI 定位为"命令式运维界面"，交互深度低于 GUI；共享 domain 逻辑保证一致性 |
| R3 | React 包体 | 相对 Svelte/Solid 更大（数百 KB gzip） | 接受：本地应用；按 Route 懒加载；不把包体当首要指标 |
| R4 | Android 通道的稳定性 | Termux/Node 24 属第三方运行环境；Android WebView 后台节流可能中断 SSE | Termux 明确降级为"可用/试验性"；一等移动产物是 Tauri APK；SSE 断线必须按 02:270-280 全量握手恢复（实现保证，非侥幸） |
| R5 | 浏览器指纹稳定性 | localStorage 被清/隐私模式 → 新指纹 → 重新验证 | WebUI 提供"重新生成标识"向导与 `CLIENT_UNVERIFIED` 引导页（1.2 节流程） |
| R6 | Rust 薄壳维护 | 团队需少量 Rust 知识 | 限制职责：系统标识、keyring、updater；禁止把业务逻辑移入 Rust |
| R7 | 端上敏感数据面 | `GET /api/v1/config` 返回配置全文（含潜在明文 options，见上份 HTTP 报告 S4） | 前端默认折叠 content 原文、secret 字段打码显示；不持久化到端上（第六步） |
| R8 | 240fps 的平台可达性 | 只有合成器/GPU 轨能接近 240fps：macOS WKWebView 高刷显示可达；Linux WebKitGTK 常见 60Hz；Android WebView 一般 60-120Hz | 合成轨设计 + rAF 时间戳探测实际刷新率并按 240→120→60 降级；硬性 240fps 场景走 Rust 原生 GPU 轨（见 4.6） |

### 3.3 后端契约现状的 4 个衔接点（前端不得臆断）

| # | 现状 | 前端处理策略 | 标注 |
|---|---|---|---|
| C1 | 超 4 MiB 请求实际返回 500 `INTERNAL_ERROR` 而非 413（server.ts:107,742 与 02A:1034 不一致） | 客户端仍按 413 语义渲染"文件过大"；遇到 500 提示重试 | 已确认差异（上份报告 D2） |
| C2 | 428 幂等特例在 Handler 内，缺 key+body 无效时可能先 400（server.ts:311,617 与 02A:19 不一致） | 客户端总是先本地校验再发送，避免依赖服务端顺序 | 已确认差异（上份报告 D4） |
| C3 | `/api/v1/events` 无 query/header Schema，任意 query 被接受（server.ts:202） | 客户端不依赖该行为，固定无 query 请求 | 已确认差异（上份报告 D1） |
| C4 | 404/405 非 ErrorEnvelope（无 `setNotFoundHandler`） | api-client 把非 Envelope 响应也归一化为 `LensApiError(code='HTTP_404')`，避免解析崩溃 | 已确认差异（上份报告 D3） |

---

## 第四步：架构设计

### 4.1 仓库结构（独立前端 monorepo，禁止循环依赖）

> 背景事实：lens-core 当前是**单包源码级导入**（全仓仅根 `package.json`，见上份报告 D14），且本任务硬约束"不修改代码"。因此前端独立建仓 `lens-ui`，通过 `packages/contracts-types` 以**类型快照 + 生成器**方式同步 lens-core 的 wire 类型，保持单一事实来源且无运行时依赖。

```text
lens-ui/
├── package.json                     # name: lens-ui, packageManager: pnpm@11.x, type: module
├── pnpm-workspace.yaml              # packages: ["apps/*", "packages/*"]
├── tsconfig.base.json               # strict + noUncheckedIndexedAccess + exactOptionalPropertyTypes
├── packages/
│   ├── contracts-types/             # wire 类型：ErrorCode/ErrorEnvelope/RuntimeEvent/Page/领域摘要
│   │                                #   来源：lens-core/packages/contracts/src（生成器 contracts-sync）
│   ├── api-client/                  # 传输抽象、身份、错误归一化、幂等、分页、SSE 客户端（零 UI 依赖）
│   ├── domain/                      # 领域模型 + Zustand stores（session/identity/tasks/agents/runs/calls/context/config）
│   └── ui-core/                     # 跨 Web/GUI 共享的 React 组件与 hooks（页面骨架、数据表、消息流、Call 审批卡、PairGate）
├── apps/
│   ├── webui/                       # React + Vite + PWA（service worker、manifest、同源反代说明）
│   ├── gui/                         # Tauri 2 shell：apps/gui/src（React，复用 ui-core 页面路由）+ apps/gui/src-tauri（Rust 薄壳）
│   └── tui/                         # Ink CLI：命令路由 + 表格/流式渲染，复用 domain + api-client
└── scripts/
    ├── contracts-sync.mjs           # 拉取 lens-core contracts 类型快照（只读，无运行时依赖）
    └── platform-smoke.mjs           # 三平台健康/SSE 握手冒烟（发布门禁）
```

依赖方向（单向，禁止反向）：

```mermaid
flowchart TD
  CT["packages/contracts-types"] --> AC["packages/api-client"]
  CT --> DM["packages/domain"]
  AC --> DM
  DM --> UC["packages/ui-core"]
  CT --> UC
  UC --> W["apps/webui (React + PWA)"]
  UC --> G["apps/gui (React + Tauri 2)"]
  DM --> T["apps/tui (Ink)"]
  AC --> T
  G --> R["apps/gui/src-tauri (Rust 薄壳: 系统标识/keyring/updater)"]
  W --> P["HTTP/SSE → lens-core 127.0.0.1:4317 (02:9-25)"]
  G --> P
  T --> P
```

### 4.2 API client 设计（`packages/api-client`）

#### 传输抽象

- `HttpTransport`：基于 `fetch` + `AbortController`，注入 `baseUrl` 与身份头拦截器；统一超时（写操作默认 30s，`context/compact` 放宽到 5min，02A:1035 同步阻塞）。
- `SseTransport`：**不用浏览器 EventSource**（不能带自定义 `X-Lens-*` 头，02:33），改用 `fetch` + `ReadableStream` 按 SSE 帧规范解析（`id:`/`event:`/`data:`，server.ts:918-919 的单行 JSON data 格式）；三端同一实现。
- 取消：所有请求接受 `AbortSignal`；组件卸载/页面切换即 abort。

#### 标识生成（native 与 browser 两套）

- `nativeIdentity`（GUI/TUI）：
  - MAC：GUI 经 Tauri command 读 Rust 侧网络接口（macOS `en0`/Linux 首选非 loopback 物理接口），只用于请求头，**不落盘**（02:74：日志不记录 MAC，前端同样最小化）。
  - `hardware_id`：首次启动生成随机 UUID，持久化到 keyring（macOS Keychain / Linux Secret Service；TUI 退化为 `~/.config/lens/hardware-id`，权限 0600）。
- `browserIdentity`（WebUI/PWA）：`fingerprint` 为本地生成的 32 位随机 hex + 版本号，持久化于 localStorage（02:52 客户端自定算法；隐私模式/清缓存会导致新指纹，配套重新验证引导）。
- `computeClientId(identity)`：按 02:60-70 公式实现同款 payload 计算（`lens-client-id-v1\nkind=...` + base64url），用于 403 引导页展示自己的 `client_id`（403 响应体不含该字段，ErrorEnvelope 只有 code/message/retryable/details，server.ts:871-879；GUI/TUI 也可直接读 `config/pair.json`，WebUI 不能读本地文件，必须本地计算）。

#### pair 验证引导（三端统一状态机）

```mermaid
stateDiagram-v2
  [*] --> "未配对: 每请求带身份头"
  "未配对: 每请求带身份头" --> "403 CLIENT_UNVERIFIED" : "Server 追加 isVerified=false (02:102-110)"
  "403 CLIENT_UNVERIFIED" --> "引导页: 展示 client_id + 步骤" : "提示编辑 config/pair.json (02:114)"
  "引导页: 展示 client_id + 步骤" --> "轮询重试(2s)" : "用户改 isVerified=true (02:118-120)"
  "轮询重试(2s)" --> "已配对" : "请求通过"
  "已配对" --> "已配对" : "每次请求重新检查 (02:126)"
  "已配对" --> "403 CLIENT_UNVERIFIED" : "pair 热加载吊销 (02:122)"
```

#### 统一错误归一化

- `parseErrorEnvelope(body, correlationId)` → `LensApiError { code, httpStatus, message, retryable, details, correlationId }`；错误码类型直接来自 `packages/contracts/src/errors.ts` 的 `ERROR_CODES`（77 个，已确认）。
- 自动重试策略：仅 GET/HEAD 且 `retryable=true` 时指数退避重试（1s/2s/4s/8s，带 jitter，上限 4 次）；写操作只提示"可安全重试"（幂等键保护，见下）。
- 非 Envelope 响应（404/405 现状 C4）也归一化为 `LensApiError`，`code='HTTP_404'` 等，避免 UI 解析崩溃。

#### Idempotency-Key 生命周期

- `createIdempotencyKey()`：`crypto.randomUUID()`（1-128 ASCII 子集 `[A-Za-z0-9._:-]` 满足，02A:19）。
- 仅 `POST /api/v1/agents/:agent_id/messages`（server.ts:310-327）与 `POST /api/v1/calls`（server.ts:616-626）使用；一次用户动作生成一个 key，**重试复用同一 key**，成功后保留（前端 SessionStorage 缓存 key→结果，页面刷新后由服务端幂等映射继续保证一致，Level 2:357）。
- 409 `MESSAGE_REQUEST_KEY_CONFLICT`/`DIRECT_REQUEST_KEY_CONFLICT`（errors.ts:46-47,54-55）→ 展示"该请求键已绑定不同内容"，要求用户重新操作。

#### cursor 分页封装

- `usePagedCollection(route, filters)`：封装 02A 分页语义——首次 `limit=pageSizeDefault(100)`；`next_cursor` 续页；**同一 `collection_revision` 内拼接**，`PAGE_REVISION_CONFLICT`（server.ts:799-801）时自动重置到第一页并提示（02A:286；Level 2:672）；`PAGE_CURSOR_INVALID`（07:73；02A:274）时清空重取。

#### SSE 断线重连与握手

- `createSseClient()`：连接 → 缓冲事件 → 收到 `subscription.ready`（sequence 1）→ 拉取 `/api/v1/snapshot`（server.ts:188-200）→ 按 `state_revision`/`metadata_revision`/三个摘要与缓冲事件对齐（02:251-255）→ 进入同步态。
- 重连：指数退避（1s 起，上限 30s）+ jitter；每次重连都是**完整握手**（02:270-280；07:269 不补发）。
- 失效驱动：`entity.changed` → 按 `changes[].read_route` 失效对应 TanStack Query 键（07:227, 231）；`stream.delta` → 只进 Zustand 流式 buffer（不推进 revision，07:207）；`attention.required` → GUI 系统通知 / WebUI 角标 / TUI 铃声（07:233-248）。
- 吊销：收到连接被关闭且下次请求 `CLIENT_UNVERIFIED` 时，进入 pair 引导页（02:122）。

### 4.3 三端复用边界

```mermaid
flowchart TD
  subgraph SHARED["共享层（必须共享）"]
    CT["contracts-types: 全部 wire 类型"]
    AC["api-client: HTTP/SSE 传输、身份、错误归一化、幂等、分页"]
    DM["domain: 领域模型 + Zustand stores + 流式 buffer"]
    EF["错误处理与文案（LensApiError → 用户提示）"]
  end
  subgraph WEB["apps/webui（端层）"]
    WD["React DOM 渲染 + 路由 + PWA service worker"]
    WN["browserIdentity 指纹 + localStorage"]
  end
  subgraph GUI["apps/gui（端层）"]
    GD["React DOM 渲染（复用 ui-core 页面）+ 托盘/通知/菜单"]
    GN["nativeIdentity 经 Tauri bridge + keyring + updater"]
  end
  subgraph TUI["apps/tui（端层）"]
    TD["Ink 终端渲染 + 命令路由 + 表格/流式文本"]
    TN["nativeIdentity + ~/.config/lens 0600 文件"]
  end
  SHARED --> WEB
  SHARED --> GUI
  SHARED --> TUI
```

复用边界结论：**必须共享**——wire 类型、API client、领域模型、状态 store、错误归一化（对应硬约束"共享 API client + 共享领域/状态逻辑"）；**允许分端**——渲染层（DOM/Ink）、输入方式、平台能力（指纹 vs MAC/keyring）、发布通道。`ui-core` 只服务 Web/GUI，TUI 不引用它（避免把 DOM 依赖带进终端）。

### 4.4 每端形态

#### WebUI（浏览器 / PWA）

- 屏幕结构：左侧导航（Dashboard / Tasks / Calls 审批 / 历史 / Config / Pair 状态），右侧主区；顶部连接状态（`/health/ready` 轮询 5s + SSE 心跳）。
- 关键页面（按 02A Route 分组）：
  - Dashboard：health 状态、Snapshot 摘要（server.ts:188-200）、attention 列表。
  - Task/Agent：Task 列表/详情（02A §7，02A:661-751）、Agent 详情（Messages + Run timeline + Context + Capabilities 面板）。
  - Calls：`WAITING_USER`/`WAITING_REVIEW` 审批队列（02A §11，02A:950-1022），approve/reject/cancel。
  - 历史：Runs/Steps/ModelAttempts/Partitions 分页浏览（02A §9，02A:779-808）。
  - Context：override-targets 审计、ContextOverride CRUD、visibility/reorder/preview/compact/fork（02A §10，02A:809-949）。
  - Config：validate → PUT（02A:657），显示 `expected_file_digest` 冲突提示。
- SSE 实时刷新：`stream.delta` 直写当前 Step 的流式文本；`entity.changed` 失效对应列表；断线时顶部横幅 + 全量握手。

#### GUI（Tauri 2 桌面壳）

- 与 WebUI 共用同一 React 页面路由（`ui-core`），差异在：原生菜单/托盘、系统通知（`attention.required`，07:233-248）、native 身份（Rust bridge）、keyring 存储、Tauri updater。
- 屏幕结构同 WebUI，另加"连接设置"（baseUrl、TLS 证书提示）与"关于/更新"页。

#### TUI（Ink）

- 命令式界面（`lens` 入口 + 子命令）：
  - `lens status`：`/health/ready` + snapshot 摘要。
  - `lens tasks` / `lens task <id>`：Task/Agent 列表与详情。
  - `lens agent <id>`：消息流 + 当前 Run 流式输出（SSE 订阅 + `stream.delta`）。
  - `lens calls`：审批队列；`lens call approve <id>` / `reject` / `cancel`。
  - `lens history`：分页浏览 Runs/Attempts/Partitions。
  - `lens context <agent_id>`：context 浏览与 override-targets。
  - `lens config`：validate/PUT 草稿编辑。
  - `lens pair`：pair 引导（打印 `client_id` + watch 轮询直到验证通过）。
- 渲染：Ink 表格/面板 + 流式文本区；避免复杂交互（R2 取舍）。

### 4.5 状态与数据流（sequenceDiagram）

以"创建 Task → 创建 Agent → 入队消息 → Run 推进 → 查看 Call/Result"为例：

```mermaid
sequenceDiagram
  participant U as "用户"
  participant S as "端上 Store (domain)"
  participant C as "api-client"
  participant API as "lens-core (server.ts)"
  participant EB as "EventBus (event-bus.ts)"

  U->>S: "新建 Task"
  S->>C: "POST /api/v1/tasks {title} (server.ts:251-254)"
  C-->>S: "201 TaskSummary"
  U->>S: "新建 Agent"
  S->>C: "POST /api/v1/tasks/:task_id/agents (server.ts:269-283)"
  C-->>S: "201 AgentSummary"
  S->>C: "GET /api/v1/events (SSE 订阅, server.ts:202-207, 898-925)"
  API->>EB: "subscribe() -> subscription.ready seq=1 (event-bus.ts:87-107)"
  S->>C: "POST /api/v1/agents/:agent_id/messages + Idempotency-Key (server.ts:310-327)"
  API-->>S: "202 (消息已入队, agentRuntime.kick server.ts:325)"
  S->>C: "GET /api/v1/snapshot 建立基线 (server.ts:188-200; 02:251)"
  loop "Run 推进"
    API-->>S: "entity.changed: run/step/attempt (store.ts:5233-5238)"
    S->>C: "按 changes[].read_route 拉取对象 (07:227,231)"
    API-->>S: "stream.delta: 文本/思考增量 (runtime.ts:653-662; 07:207)"
  end
  API-->>S: "entity.changed: call state=WAITING_USER"
  U->>S: "审批 Call"
  S->>C: "POST /api/v1/calls/:call_id/approve (server.ts:630-646)"
  API-->>S: "200 CallDecisionResponse"
  API-->>S: "entity.changed: call COMPLETED + result"
  S->>C: "GET /api/v1/results/:result_id (server.ts:647-649)"
  C-->>S: "ResultDocument -> UI 展示"
```

关键点：端上 UI 不依赖 SSE 事件携带状态补丁，**每次都以对象/分页 Route 的返回为事实**（Level 2:691、07:227）；SSE 只负责"失效 + 时序"。

---

### 4.6 渲染性能目标与帧分离（60fps 数据轨 / 240fps 合成轨）

**目标（用户定义）**：WebUI 与 TUI 全程 60fps；GUI 中与 API 交互的部分 60fps，过渡动画、屏幕滚动等与 React/API 无关的部分最高 240fps。

**帧预算**：

| 帧率 | 每帧预算 | 归属 |
|---|---:|---|
| 60fps | 16.67 ms | 数据轨：React 提交 + layout + paint（API/SSE 驱动） |
| 240fps | 4.17 ms | 合成轨：仅合成器/GPU（动画、滚动、canvas 绘制），不经过 React |

**双轨渲染架构**：

```mermaid
flowchart TD
  subgraph DATA["数据轨（60fps 上限，经 React）"]
    A["SSE 事件 / API 响应"] --> B["环形缓冲 + FrameScheduler（domain 共享）"]
    B --> C["每显示帧最多一次采样 (rAF)"]
    C --> D["React 提交（useSyncExternalStore / TanStack Query 失效）"]
    D --> E["DOM 更新（虚拟列表 + content-visibility）"]
  end
  subgraph COMPOSITE["合成轨（240fps 目标，不经 React）"]
    F["CSS transform/opacity 动画（WAAPI element.animate）"]
    G["canvas/WebGL 虚拟滚动与可视化（独立 rAF 循环）"]
    H["GUI 硬 240fps：Rust 原生 GPU 表面（wgpu，Tauri 桥接，选项）"]
  end
  A --> F
  A --> G
  A --> H
  E --> I["60fps 平台：macOS/Linux/Android WebView"]
  H --> J["240fps 平台：macOS 高刷显示为主"]
```

**规则与实现要点**：

1. **数据轨以 60fps 为上限，而不是目标值**：`stream.delta`（runtime.ts:653-662）与 `entity.changed`（store.ts:5233-5238）先进入 domain 的环形缓冲，`FrameScheduler` 在每个显示帧（rAF）至多采样一次并提交 React。React 的渲染频率天然被钉死在 ≤ 显示刷新率，API 处理预算留 <2ms（SSE payload 受 `sse.maxBufferedBytes=1 MiB` 约束，`config/lens.jsonc:29`）。
2. **合成轨必须绕过 React**：动画与滚动不得触发组件 re-render。CSS `transform`/`opacity` 动画用 Web Animations API（`element.animate`）交给合成线程；滚动容器用原生合成滚动 + 虚拟化（只保留可见行 DOM），并把高频内容放到 canvas 层命令式绘制（消息时间线、Artifact 查看器、图表）。
3. **canvas/WebGL 轨有自己的 rAF 循环**：按实际显示刷新率绘制，`devicePixelRatio` 对齐；数据从共享 store 流入（`useSyncExternalStore` 只负责"数据到了"，像素由 canvas 循环画），因此画布可跑到显示上限而 React 仍 60fps。
4. **GUI 硬性 240fps 场景**：WebView 合成在 Linux WebKitGTK（常见 60Hz）与 Android WebView（常见 60-120Hz）达不到 240fps（已确认平台差异存在，具体上限为推测）。对这些场景（如全屏 Artifact 播放器/时序可视化），GUI 提供 Rust 原生 GPU 渲染器（wgpu）独立表面，经 Tauri 命令/事件桥接数据——**设计选项，需原型验证 Tauri 2 多窗口+原生视图可行性（推测）**。
5. **刷新率探测与降级**：用 rAF 相邻时间戳测量实际刷新率（无标准 API），按 240→120→60 自适应；动画时长与滚动惯性参数随之调整，保证低刷显示上观感一致。
6. **TUI 的 60fps 定义**：指 60Hz 更新节奏（状态采样 + 最小 cell diff 重绘），帧预算 16.7ms；Ink 的全树协调在大屏高吞吐流下可能超预算，因此 TUI 渲染层做成**可插拔 diff 渲染器**（只写变化 cell）；需要极高速文本流时提供 raw stdout 后门绕过 Ink 布局。终端自身吞吐是上限（60Hz 量级），240fps 在终端没有意义（已确认终端不承诺高刷）。
7. **禁止清单**：动画/滚动每帧不修改 layout 类属性（top/left/width/height）；不做全屏 `requestAnimationFrame` 驱动 React 重渲染；不把 canvas 像素数据经 React state 传输。

---

## 第五步：平台矩阵与打包

### 5.1 形态 × 平台支持矩阵

| 形态 | macOS | Linux | Android | 说明 |
|---|---|---|---|---|
| WebUI（React PWA） | 一等公民 | 一等公民 | 一等公民（浏览器 + PWA 安装） | 浏览器无安装门槛；PWA 需 HTTPS（localhost 例外），Android Chrome 支持安装到桌面 |
| GUI（Tauri 2） | 一等公民 | 一等公民 | **一等公民（Tauri APK）** | Android 上唯一的一等原生产物；Tauri 2 官方支持 Android 构建 |
| TUI（Ink/Node） | 一等公民 | 一等公民 | 可用（试验性，走 Termux） | Termux + Node ≥24 可运行；**明确不作为发布产物**，无自动更新、无签名（README.md 声明首发目标仅 Windows/Linux x64；Termux 可行性为推测） |

**Android 统一覆盖结论**：GUI 形态的 Tauri 2 APK 是 Android 的一等覆盖产物（同一 React 前端、native 身份、keyring 可用）；WebUI 的 PWA 是浏览器通道（browser 指纹身份）；TUI 在 Android 明确走 Termux 且降级为"可用/试验性"。

**刷新率上限（4.6 双轨的落点）**：数据轨三平台均按 60fps 保证；合成轨的 240fps 只在 macOS 高刷显示上承诺，Linux（WebKitGTK）与 Android（WebView）按探测降级到 120/60fps，硬 240fps 场景走 GUI 原生 GPU 轨（选项，推测）。

### 5.2 构建、签名与更新

| 形态 | 构建产物 | 签名 | 自动更新 |
|---|---|---|---|
| WebUI/PWA | `vite build` + `vite-plugin-pwa` | 无需（HTTPS 证书即信任基础） | service worker 版本检查 + manifest 版本；发布时提示刷新 |
| GUI macOS | `.app` + `.dmg`（Tauri 2） | Apple Developer ID + notarization | Tauri updater（签名更新包 + 更新服务器，`tauri.conf.json`） |
| GUI Linux | `.deb` + `AppImage` | 可选 GPG 签名 | Tauri updater 或发行版包管理器 |
| GUI Android | `.apk` / `.aab` | Android keystore 签名 | Google Play / 侧载版本；Tauri 移动端 updater 支持有限，优先走商店更新（推测，需验证 Tauri 版本能力） |
| TUI | npm 包（`pnpm pack`）或平台独立可执行 | npm 发布签名可选 | `npm` 更新 + 启动自检版本（无后台静默更新） |

发布门禁：`scripts/platform-smoke.mjs` 在每平台执行 `/health/live`、`/health/ready`、SSE 握手、一次 `POST /api/v1/tasks`（不落库的只读探测除外，写操作用临时 Task 并归档）以验证端到端（该脚本属于**设计**，不要求现在运行）。

---

## 第六步：安全与信任边界

### 6.1 本地 API 不应被任意网页调用（WebUI 浏览器场景）

- **CORS 现状**：lens-core 未注册任何 CORS 头（全仓 rg 无 `cors`/`Access-Control-*`，已确认），浏览器跨源 `fetch` 会被阻止。因此：
  - 开发：Vite dev server 用 proxy 把 `/api/v1` 转发到 `http://127.0.0.1:4317`（proxy 属于前端配置，不修改 lens-core）。
  - 生产 PWA：由同源反向代理（Caddy/nginx）暴露，代理把 `/api/v1/*` 与 `/api/v1/events` 转发到后端；这样浏览器同源、无 CORS 需求，且不把 lens-core 直接暴露到外网。
- **CSRF**：服务端不签发 Cookie/Token、不建 Session（02:126；Level 2:136），凭证是自定义 `X-Lens-*` 头，传统 CSRF（凭 Cookie 自动携带）面低；剩余风险来自"任意网页诱导用户在同一浏览器执行 PWA 内操作"——缓解：PWA 页面内操作按钮要求显式确认（尤其 `command_run` 类能力，见 S1 现状），并启用 CSP（`default-src 'self'`，禁止内联脚本）。
- **指纹稳定性与隐私**：browser 指纹存 localStorage；清除站点数据会生成新指纹 → 引导重新验证（第五步 PairGate 流程）。隐私模式可能每次会话新指纹，属可接受降级（白名单语义，02:52）。

### 6.2 GUI/TUI 原生标识的最小化收集

- **MAC**：只用于每次请求头（02:33-43），**不落盘**；端上日志/诊断不得记录 MAC（服务端已承诺日志不记录 MAC，02:74，前端同标准）。GUI 经 Tauri 命令读取后仅存于请求内存。
- **hardware_id**：GUI 存 keyring（macOS Keychain / Linux Secret Service）；TUI 存 `~/.config/lens/hardware-id`（0600）；WebUI 不收集硬件信息。
- **client_id**：由 `computeClientId()` 按 02:60-70 公式计算，仅用于引导页展示与本地诊断；它是索引不是 secret（02:74）。

### 6.3 pair 白名单人工验证的三端引导

- 统一文案约束：三端都使用"设备白名单"措辞，**不得描述为强认证**（Level 2:156）。
- 流程（02:102-120）：未知设备首次请求 → Server 追加 `isVerified=false` 记录并 403 → 引导页/弹窗/打印显示该设备 `client_id` → 用户编辑 `config/pair.json` 将 `isVerified` 改为 `true` → Server 热加载（02:118）→ 客户端轮询重试通过。
  - WebUI：403 页显示 `client_id` 与"打开 pair.json"步骤，2s 轮询自动恢复。
  - GUI：弹窗 + "打开配置文件"按钮（Tauri 打开系统编辑器），轮询自动恢复；pair 热加载吊销时立即弹回引导页（02:122）。
  - TUI：`lens pair` 打印指引并 watch（每 2s 重试 + 显示记录是否已出现）。

### 6.4 TLS 开启时的证书信任

- 服务端：TLS 默认关闭，启用后不得静默回退（02:27；server.ts:108）。
- 客户端：api-client **默认校验证书链，不提供"跳过校验"开关**；自签证书场景引导用户把 CA 安装到系统信任库（macOS Keychain / Linux ca-certificates / Android 用户 CA），PWA 场景要求浏览器信任该 CA。
- `baseUrl` 变化（http→https）时 UI 提示重新验证；`transport` 字段可从 `GET /health/ready`/Snapshot 侧确认（server.ts:143 记录 transport，客户端不必依赖）。

### 6.5 敏感数据存储建议

- **Provider Token**：端上不存储。Token 仅存在于服务端配置的环境变量引用（`apiKey: {env: "OPENAI_API_KEY"}`，`config/lens.jsonc:9` 的 options 形态；01 分册与 02A:643 区域）；Provider 调用只在服务端（AI SDK 运行于 lens-core，已确认）。
- **配置内容**：`GET /api/v1/config` 返回配置全文（server.ts:209），端上默认折叠 content 原文、对 `options` 中疑似 secret 字段打码；不写入端上缓存（R7）。
- **Idempotency-Key 与 cursor**：仅保存在内存/SessionStorage，随会话结束清除；不做日志持久化。
- **Artifact 内容**：下载流式处理（server.ts:675,681），端上仅按需缓存渲染所需片段，不做全量落盘（GUI 提供"另存为"显式导出）。

---

## 自查清单

- [x] 全部 API 事实有出处：每条标注"已确认/推测"并附 02/02A/07/Level 2/contracts/server.ts 的 文件:行号；未臆造 Route 或端点。
- [x] 候选组合无遗漏：给出 4 组（A/B/C/D），每组包含 WebUI 框架、GUI 容器、TUI 技术、状态管理、构建工具、monorepo 工具，并用一张对比表覆盖复用率、三平台、包体、启动、维护、生态、学习成本、API 契合度。
- [x] 三平台覆盖明确：第五步矩阵给出每个形态 × macOS/Linux/Android 的支持级别；Android 覆盖方式明确（Tauri APK 一等 + PWA 通道 + Termux 试验性），TUI 是否走 Termux已明确。
- [x] 推荐方案明确且落到本项目（本地信任边界、三形态复用、小团队维护、Android、SSE、发布更新），并列出 7 项风险与取舍、4 项后端契约现状衔接点。
- [x] 架构四要素齐备：仓库树（禁环依赖）、API client 设计（传输/身份/pair 引导/错误归一化/幂等/分页/重连/取消）、共享边界 Mermaid、状态流 sequenceDiagram。
- [x] 性能目标落实：WebUI/TUI 60fps（数据轨）与 GUI 240fps（合成轨）按双轨架构设计，含帧预算、平台上限与降级策略（4.6）。
- [x] 安全审计覆盖：CORS/CSRF、指纹稳定性、MAC/hardware_id 最小化、pair 三端引导、TLS 信任、敏感数据存储。
- [x] Mermaid 图独立成块、节点文字加引号。
- [x] 未修改 lens-core 代码、未安装依赖、未运行构建/测试；本设计为独立前端仓库 `lens-ui` 的规划，与 lens-core 现有单包结构（上份报告 D14）通过 `contracts-types` 快照衔接。
