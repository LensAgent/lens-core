# Lens Harness 启动器仓库设计（设计材料，非当前规范）

> 状态：待决策，未开始实现
>
> 日期：2026-09-15
>
> 适用基线：`lens-core` `cd3ce6b`（分支 `feat/continue-front-end-test`）、`lens-facet` `fcbdefb`、`lens-remote-executor` `ed2a43f`
>
> 本文是特定日期、特定工作树的设计结果，**不是当前规范**，也不证明代码已实现其中任何行为。
>
> 当前文档入口：[README](../../README.md)、[Level 1 架构](../architecture/harness-level1-architecture.md)
>
> 文档规则：[文档生命周期](../DOCUMENT-LIFECYCLE.md)

## 1. 目标与非目标

目标：一条命令让客户在本地笔记本上装好并启动整套 Lens Harness。

```
npx @lensagent/lens web
```

默认安装并启动三个组件（Facet 前端、Core 后端、Executor），可参数化为只启动其中一部分或连接远端 Executor。

非目标：

- 不是新的 Harness 实现。启动器不含业务逻辑，不复制 Core 的状态机，不解析 Capability。
- 不做多用户托管、容器编排或远程部署。目标是单人本地笔记本。
- 不替代 `docs/architecture/`。三个组件的行为契约仍由各自仓库定义。

## 2. 仓库与命令命名

| 候选 | 优点 | 缺点 |
|---|---|---|
| **`lens-harness`** | 与产品名一致；与 `lens-core`/`lens-facet`/`lens-remote-executor` 并列时读作总入口 | 可能被误读为"Harness 本体"，而它其实是分发层 |
| `lens-cli` | 含义精确、无歧义 | 只描述形态，不描述职责；未来若加 GUI 就不准确 |
| `lens-up` | 借用 `docker compose up` 的直觉 | 把仓库绑在一个子命令上 |
| `lens-launcher` | 描述准确 | 偏长，且 npm 包名与仓库名会不一致 |

**建议：仓库 `lens-harness`，npm 包 `@lensagent/lens`，可执行文件 `lens`。**

理由：客户敲的是包名，`npx @lensagent/lens web` 比 `@lensagent/lens-cli` 短且读得通；仓库名与产品名一致，四个仓库并列时它显然是入口。

`lens` 这个可执行名与 Kubernetes IDE "Lens" 冲突，但只在 `npm i -g` 时污染 PATH；`npx` 场景不受影响。如果要保留全局安装，另提供 `lensh` 别名（与 `dsh` 同构）。

## 3. 从代码确认的约束

以下每条都从当前基线的代码确认，是设计的前提而不是假设。

| # | 事实 | 位置 | 对启动器的后果 |
|---|---|---|---|
| C1 | 三个仓库都是 `private: true`、无 `bin`、无 `exports`/`main` | 各 `package.json` | 今天**任何一个都无法被安装或引用**。发布是第一个前置工作，不是收尾工作 |
| C2 | Core 已有可编程入口 `launchCore({ installRoot, configPath })` | `src/core/host.ts:24`、`src/launch.ts:5` | 启动器可以**引用**而不是 spawn Core，端口、根目录、配置路径都能显式传入 |
| C3 | `installRoot` 默认 `process.cwd()` | `src/core/host.ts:36` | `npx` 的 cwd 是客户当时所在的任意目录。启动器**必须**显式传入根目录，否则数据库和配置会散落 |
| C4 | Facet 的 API client 不带 `baseUrl`，一律同源 | `packages/api-client/src/client.ts:27` | Facet 必须与 Core **同源**。否则要么改客户端，要么加反向代理 |
| C5 | Core 没有静态资源路由 | `src/http/server.ts` 全量 Route | 同源要求无法直接满足，需要新增能力（见 D1） |
| C6 | Core 依赖 `better-sqlite3`（原生模块） | `package.json` | 安装受 Node ABI 与预编译产物影响，是跨平台安装的主要失败源 |
| C7 | Executor 是独立 gRPC 进程，需要 PATH 上有 `git`，有持久状态目录 | `lens-remote-executor`，Level 1/09 | 不能进程内托管。它是文件与终端 Capability 的唯一校验边界 |
| C8 | 未知客户端被自动写入 pair 文件并置 `isVerified: false`，随后 403；**没有审批 Route** | `src/core/access.ts:88`、`:124` | 首次打开浏览器必然 403。今天只能手改 JSON。启动器**必须**接管配对，否则"一条命令启动"不成立 |
| C9 | Facet 与 Core 通过 `runtime_contract_digest` 握手，digest 不符会进入重同步循环 | Level 3 02/07 | 三个组件的版本必须成套锁定，混装会得到一个永远连不上的界面 |
| C10 | `proto/executor.proto` 在 Core 与 Executor 各存一份，无漂移检测 | 两仓库 `proto/` | 启动器是唯一能在运行前断言两侧协议一致的位置 |
| C11 | 三个仓库都要求 `engines: node >=24` | 各 `package.json` | `npx` 用客户现有的 Node 运行。低版本必须快速失败并给出可执行的下一步 |
| C12 | Provider 凭据缺失或配错时，失败此前只表现为 `RUNTIME_FAILED` | 本基线已改为 `MODEL_STREAM_FAILED` + `error_message` | 首次运行**必须**引导凭据配置，并在启动时自检，而不是让客户在对话里撞墙 |

## 4. 架构决策

### D1 单端口同源：Core 增加 `webRoot`

**决策**：`LaunchOptions` 增加可选 `webRoot`；给定时 Core 从同一个 Fastify 实例伺服 Facet 构建产物，SPA fallback 到 `index.html`。启动器把 `@lensagent/facet-dist` 的路径传进去。

**理由**：C4 决定了同源不可回避。三种做法里，
- 改 Facet 支持跨源：要引入 CORS 与凭据传递，把一个部署问题变成协议问题；
- 启动器自建反向代理：多一跳、多一个端口、多一份代理规则（今天在 `apps/webui/vite.config.ts` 里已有一份）；
- Core 伺服静态资源：一个端口、零代理、零 CORS。

代价：Core 多一个可选依赖与一条路由。这是三者中最小的改动，并且只在传入 `webRoot` 时生效，不影响现有部署。

### D2 Facet 以预构建产物发布

**决策**：Facet 仓库发布 `@lensagent/facet-dist`，内容是 `vite build` 的产物加一个导出根路径的入口。客户机器上不跑 Vite、不装 React 工具链。

**理由**：客户要的是运行，不是构建。前端构建依赖是三个组件里最重的一份，且构建失败与运行失败对客户来说无法区分。

### D3 Executor 作为子进程

**决策**：Executor 由启动器 spawn，绝不进程内托管；启动器只透传它自己的环境变量白名单所允许的变量。

**理由**：C7。它是文件、终端、Git、搜索 Capability 的唯一校验边界，与 Core 同进程会让这个边界失去意义。

### D4 版本三元组锁定与启动前断言

**决策**：启动器的 `package.json` 用**精确版本**（非 `^`）依赖三个组件，一次发布对应一个已验证的三元组。启动时断言 Core 与 Executor 的 proto 契约版本一致，不一致就拒绝启动并指名两侧版本。

**理由**：C9 和 C10。混装的表现是"界面一直在重连"或"调用莫名失败"，都不指向版本，客户无法自查。启动器是唯一同时知道三个版本的地方。

### D5 状态目录固定在 `~/.lens`

**决策**：默认 `installRoot = ~/.lens`（遵循 `XDG_DATA_HOME`/`LOCALAPPDATA` 时用对应位置），`--data-dir` 可覆盖。布局见 §7。

**理由**：C3。`npx` 的 cwd 不可预测，把 SQLite 和配置写在那里等于让客户的数据取决于他当时站在哪个目录。

### D6 首次运行由 CLI 完成配对

**决策**：`lens web` 首次启动时，启动器监听 pair 文件；浏览器打开后 Core 会追加一条 `isVerified: false` 记录，CLI 在终端显示该客户端指纹并请求确认，确认后写入 `isVerified: true`。`--yes` 可跳过确认自动批准本机首个客户端。

**理由**：C8。这是"一条命令就能用"与"打开就是 403，去改 JSON"之间的全部差别。批准动作留在终端而不是自动静默完成，因为 pair 文件是设备白名单，静默批准会让这个机制失去意义。

**不做**：不默认开启 `EXECUTOR_AUTO_VERIFY`。它绕过 Executor 侧的配对校验，只适合本机调试。

### D7 凭据与配置放在工作区之外，权限 0600

**决策**：配置默认写在 `~/.lens/config/lens.jsonc`，创建时 `0600`；启动器拒绝把配置目录当作 Workspace 加入 Project。

**理由**：本基线上已确认，Agent 能 `read_file` 位于 Workspace 内的配置文件，也能通过 `terminal_command_run` 读取 Core 进程的环境变量。把配置放在任何 Workspace 之外是最低要求；`0600` 防止同机其他用户读取。这不构成对本机恶意 Agent 的隔离——真正的隔离需要以独立 OS 用户运行 Core。

### D8 `doctor` 是一等命令

**决策**：`lens doctor` 逐项检查并给出可执行修复建议：Node 版本、`better-sqlite3` 是否可加载、PATH 上是否有 `git`、端口 4317/50051 是否可用、`NODE_EXTRA_CA_CERTS` 是否需要、Provider 端点可达性、一次最小模型探测。

**理由**：C12。本基线之前，五种互不相关的失败（缺少 API key、TLS 链不受信、认证头不对、reasoning effort 不被支持、代理隧道被拒）都只显示 `RUNTIME_FAILED`。这些应该在启动时被查出来，而不是在客户的第一次对话里。

## 5. 命令与参数

| 命令 | 作用 |
|---|---|
| `lens web` | 默认。装缺失的组件、启动全部、配对、打开浏览器 |
| `lens up` | 同 `web` 但不开浏览器（`web` = `up --open`） |
| `lens doctor` | 环境自检，不启动任何服务 |
| `lens stop` | 停止本机由启动器托管的进程 |
| `lens config` | 打开或校验配置；`lens config set-model` 引导 Provider 凭据 |
| `lens logs [component]` | 跟踪三个组件的日志 |

| 参数 | 默认 | 说明 |
|---|---|---|
| `--only core,facet,executor` | 全部 | 只启动列出的组件 |
| `--executor-endpoint host:port` | 本地 spawn | 连接已有 Executor，不在本机启动 |
| `--port` | `4317` | Core 与 Facet 的同源端口（D1） |
| `--executor-port` | `50051` | |
| `--data-dir` | `~/.lens` | D5 |
| `--config` | `<data-dir>/config/lens.jsonc` | |
| `--host` | `127.0.0.1` | 绑定地址。改为非 loopback 时必须同时给出 TLS 参数 |
| `--open` / `--no-open` | `web` 开 | |
| `--yes` | 关 | 自动批准本机首个客户端（D6） |
| `--version-check` / `--no-version-check` | 开 | D4 的契约断言 |

## 6. 启动序列

1. **前置检查**：Node 版本（C11）、`--data-dir` 可写、端口空闲。任一失败立即退出并给出修复动作。
2. **确保组件就位**：按锁定的三元组安装缺失的包（D4）。首次安装是唯一的网络步骤。
3. **确保配置存在**：无配置则从模板生成 `0600` 文件（D7），并提示尚未配置 Provider。
4. **启动 Executor**（除非 `--executor-endpoint`），等其健康端点就绪。
5. **断言契约**：Core 与 Executor 的 proto 版本（D4/C10）。
6. **启动 Core**，`installRoot` 与 `configPath` 显式传入，`webRoot` 指向 Facet 产物（D1/D5）。轮询 `/health/ready`。
7. **打开浏览器**（`web`），随后进入配对流程（D6）。
8. **前台运行**，转发日志；`SIGINT` 时按 Core → Executor 的顺序关停，等待各自的宽限期。

失败时的原则：任何一步失败都指名**是哪个组件、哪一项检查、下一步做什么**。三个进程的启动器最常见的失败模式是"起不来但不说是谁没起来"。

## 7. 目录布局

```
~/.lens/
  config/
    lens.jsonc        # 0600，Provider 凭据（D7）
    pair.json         # 设备白名单（D6）
  data/
    lens.db           # Core 的 SQLite
    artifacts/
  executor-state/     # Executor 的持久文件历史（C7）
  logs/
    core.log  executor.log
  versions.json       # 当前安装的三元组（D4）
```

## 8. 发布与版本策略

### 8.1 三个互相独立的开关

`private` 与"仓库公开"是两件不同的事，容易被当成一件：

| 开关 | 控制什么 | `npx` 可用是否要求 |
|---|---|---|
| `package.json` 的 `"private": true` | **只是 npm 发布保护**，与 GitHub 无关 | 必须去掉 |
| GitHub 仓库可见性 | 源码、历史、issue、分支 | **不要求，可以保持私有** |
| npm 包 access（`public` / `restricted`） | 谁能安装 | 必须 `public` |

**结论：GitHub 仓库可以保持私有，npm 包必须公开。** 去掉 `private: true` 不会公开仓库。

反过来不成立：scoped 包默认 `restricted`，而 `restricted` 需要付费 npm 组织，并且每个客户都要为 `@lensagent` 配置 auth token——那就没有"一条命令"了。GitHub Packages 也不解决这个问题，它的 npm registry 即使对公开包也要求认证。

### 8.2 公开发布会暴露什么

公开的 npm 包里是可读的 JS。要区分保护对象：

- 保护**历史、issue、分支、未发布工作** → 由仓库可见性解决，仓库保持私有即可。
- 保护**实现本身** → 公开发布就会暴露，与仓库可见性无关。

且当前基线下暴露面比预期更大：`apps/webui/vite.config.ts:19` 设了 `sourcemap: true`，产物中的 `.map` 带 `sourcesContent`，在本基线上实测**内嵌 183 个文件的原始源码，其中 63 个是 `.ts`/`.tsx`**。若 `facet-dist` 按现状发布，等于把完整前端源码（含注释）放进 tarball。发布产物应剥离 `.map`（CI 内保留用于排错），或明确接受这一点。

### 8.3 两种发布形态

| 形态 | 公开面 | 代价 |
|---|---|---|
| **A. 四个公开包**（下方列表） | 4 个 | 版本三元组要靠 D4 锁定与断言 |
| **B. 只公开启动器一个包**，三个组件的构建产物打进 `@lensagent/lens` | 1 个 | tarball 更大；无法单独安装组件；远端 Executor 仍需单独发 `@lensagent/executor` |

形态 B 顺带把 D4 的问题消掉：包内只有一套产物，不存在可错配的三元组。两种形态下 `better-sqlite3` 都仍从 npm 解析（C6），原生代码无法预打包。

形态 A 的包：

前置工作（C1）：三个仓库都要取消 `private`，补 `exports`/`files`，并进入 npm scope `@lensagent`。

- `@lensagent/core`：库，导出 `launch`；带 `webRoot` 支持（D1）。
- `@lensagent/facet-dist`：纯静态产物（D2）。
- `@lensagent/executor`：带 `bin` 的可执行包（D3）。
- `@lensagent/lens`：启动器，精确锁定上面三者（D4）。

启动器的版本号即产品版本号。三个组件各自的版本对客户不可见，只出现在 `versions.json` 与 `lens doctor` 输出里。

`better-sqlite3`（C6）需要覆盖客户 Node 版本的预编译产物矩阵；缺失时的回退是源码编译，需要工具链，必须在 `doctor` 里作为一项显式检查，而不是让 `npx` 在安装中途报 node-gyp 错误。

## 9. 风险与未解决问题

| 风险 | 说明 | 缓解 |
|---|---|---|
| 原生模块安装失败 | C6。跨 Node 版本/平台的主要失败源 | 预编译矩阵 + `doctor` 显式检查；必要时评估纯 JS SQLite 或 `node:sqlite` |
| Provider 配置门槛 | C12。客户拿到界面但没有可用模型 | `lens config set-model` 引导 + `doctor` 的最小模型探测 |
| 契约漂移 | C9/C10。混装表现为"一直重连" | D4 精确锁定 + 启动前断言 |
| 凭据可被 Agent 读取 | 已确认可通过 `read_file` 与读取进程环境变量取得 | D7 是最低要求；完整隔离需要独立 OS 用户运行 Core，本文未设计 |
| Windows 首次体验 | v1 声明支持 Windows 11 x64，但本文所有序列只在 macOS 上验证过 | 实施前需在 Windows 与 Linux 各跑一遍完整安装 |
| `npx` 缓存陈旧 | 客户可能跑到旧版本 | 启动时打印解析到的版本；文档给出 `npx @lensagent/lens@latest` |
| 发布即公开实现 | §8.2。仓库可私有，但公开包内的 JS 可读；当前 sourcemap 还内嵌 183 个原始源文件 | 发布产物剥离 `.map`；若实现本身要保密，选形态 B 把公开面收敛到一个包，并接受该包仍可读 |

## 10. 分阶段实施

| 阶段 | 内容 | 完成判据 |
|---|---|---|
| P0 | 三仓库可发布：取消 `private`、补 `exports`/`bin`/`files`（C1） | 三个包能从本地 registry 装上并被引用 |
| P1 | Core 支持 `webRoot`（D1）；Facet 产出 `facet-dist`（D2） | 一个端口同时给出界面与 API，无代理 |
| P2 | 启动器骨架：`up`、进程编排、健康门控、关停（D3/D5） | `lens up` 在干净机器上起全三件 |
| P3 | 首次运行：配置生成、配对、`web` 开浏览器（D6/D7） | 干净机器上一条命令到可用界面 |
| P4 | `doctor` 与版本断言（D4/D8） | 五种已知失败各自被指名 |
| P5 | 参数化：`--only`、`--executor-endpoint`、端口、`--host` + TLS | 远端 Executor 与分组件启动可用 |
| P6 | 跨平台验收：Windows 11 x64、Linux x64、darwin arm64/x64 | 每个平台一次完整安装到对话 |

P0 与 P1 是硬前置：在它们完成之前，启动器无法引用任何组件，也无法把界面与 API 放到同一个源上。
