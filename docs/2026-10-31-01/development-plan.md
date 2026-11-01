# Lens 后续开发执行方案

版本：2026-10-31 双评审修订版。状态：首轮执行中，进度见工单及 implementation-record.md。本文给出实施顺序、文件入口、拟修改的数据与接口、异常行为、验证和提交边界；未完成任务的新增文件、字段、接口、默认值和错误码仍是设计建议。任务开始、提交前和出现新证据时回读并核对最新源码，发现现有等效机制时直接复用。

## 1. 执行基线与总体安排

范围：四仓交付保障、首次使用与权限、已有能力补齐、结构提取、存储保留、功能扩展和原生 Launcher 迁移。工作项状态见 [执行清单](./task-checklist.md)，两份独立评论的处理结论见 [复审裁定](./review-decisions.md)。本文件是唯一维护的详细执行方案；原始会话定位保留在本地评审记录。

当前核对基线：Core 1af4dd2、Facet 82863d9、Executor a87283e，均在 competition/opc；Launcher ee0ffe6，在 codex/launcher-egui。HTTP 协议为 7，Core–Executor RPC 为 13。Launcher 已采用 Rust/egui 界面，操作仍经短生命周期 Node 引擎执行；不得继续以 Electron 文件作为新功能落点。

建议用以下批次推进。一个编号是一项可追踪任务，不必强行等同一个 commit；存在跨仓契约时，分别提交相关仓库并记录配套 SHA。

| 批次 | 顺序和任务 | 结束时应得到的结果 |
| --- | --- | --- |
| 0：建立开发基线 | A1 基线 → A3 跨仓合同；A0 最小夹具与 A2 仓内 CI 同时准备；A4 在结构提取前完成 | 固定源码组合能真实验证；配额等外部依赖单独跟踪，不阻塞可独立开发项。 |
| 1：首次成功使用 | B1 常驻审批 → B2 初始化 → B3a npm 一致性 → B4 模型配置 → B5a 本地状态/恢复 → B6 本地整机验收 | 用户可干净安装并首聊，升级、撤销和恢复可复核；远端能力另列 B5b/B6 扩展验收。 |
| 2a：先交付可见能力 | C1 与 C6a 同一发布批次、独立提交 → C4 → C5a → C5b | 用户能看懂实际设置和失败原因，从消息 Fork，并预览/执行文件回退。 |
| 2b：项目能力治理 | C2 项目 Skill 禁用 → C3 深度限制；C6b 来源详情随后完成 | 禁用和递归限制在刷新、重启和实际派发时都生效。 |
| 3：结构优化 | D1 Artifact → D2 项目切换 → D3 ChatView → D4 Result → D5 请求 frame | 六块架构方案全部完成首个交付；没有引入行为变化。 |
| 4：可靠性与成本 | E1 幂等响应保留、E2 Attempt 快照 → E3 实测校准 → E4 SDK/Override 核验 | 明确可验证的保留契约和真实计量，不破坏重放、缓存或审计。 |
| 5：功能扩展 | F1 空闲压缩 → F2 模型目录 → F3 Gemini；随后按场景执行 F4–F12 | 每个新功能有完整纵向链路；尚未选定的功能也保留具体落地方案。 |
| Launcher 后续原生迁移 | G0 审批引擎替换 → G1 进程管理 → G2 日志 → G3 安装恢复 → G4 CLI/服务 → G5 分发与平台验收 | 保持 B1 定义的管理服务所有权，逐个替换 Node 引擎，CLI/服务只增加宿主入口。 |

阶段不是全局串行：A2 的外部配额处理不阻塞 A0/A3/B1；D2/D3 仅在具体消息功能确实需要时提前。每个发布批次都带用户可见验收，不连续交付一长串内部提取。共享工作树禁止并行切分支/写入；热点顺序见第 10 节。

Launcher 的 Windows 完整性标签来源与启动问题已有独立排障工作。A1 核对并接收其最新提交和验证证据，B6 增加对应回归；实施时先确认文件归属，避免重复修改尚在处理的部分。

## 2. 批次 0：开发和交付基础

### A0. 增量准备可重复的隔离夹具

依赖 A1 的候选来源清单；与 A3/A2 独立推进。复用 Facet contract fixture、Launcher smoke-native-control 及各仓已有测试 helper，先补临时安装根、随机端口、真实子进程启动/就绪/退出、失败日志与 finally 清理；不新建通用测试平台。

B1/B6 授权场景必须启动实际 Core、Executor 和审批实现，模型端可以使用隔离假 Provider；不能以假组件通过来宣称 Pair/Grant 兼容。只为“端口已开但未就绪、正常停机未退出”等管理故障使用最小假组件。

故障注入按任务追加：在现有文件操作接缝模拟写入失败/磁盘空间错误，在测试代理或受控连接点制造断连，以现有可注入时钟测试租约；不填满真实磁盘、不修改系统时间，也不为尚未开展的 F/G 功能先造全部夹具。

首个交付仅支持 B1a：组件启动、审批进程结束/常驻、延迟 PairConfirm 和长管理动作期间申请。验收夹具自身在失败和取消后只清理自己创建的进程/目录，残留状态可见。B2/B6/C5/G3 所需故障点随对应行为用例补齐。

### A1. 固定源码、产物及版本组合

1. 读取四仓分支、工作树及上游；从各自正确基线创建任务分支，保留 Launcher 原生分支的独立历史。三仓后端不能因 Launcher 在另一分支就跟着切换到不存在的同名分支。
2. 为本轮候选建立一份无凭据的配套清单：四个完整 SHA、包版本、协议号、proto 摘要、打包文件摘要。使用当前仓库的版本机制，不以同名版本号推定源码相同。
3. 首次集成使用本地候选包安装到隔离目录；将“源码测试通过”“候选包安装通过”“公开发布包通过”分开记录。公开包版本未核对前，不能把缓存的旧包当成新实现。
4. 采用当前 Rust Launcher 为开发目标，原 OPC Launcher 用于旧安装迁移对照。正式发布前按实际变更提升独立组件版本；不擅自发布或覆盖已有版本。

5. 以本目录的开发方案和 task-checklist.md 为跨会话交接入口。领用任务时记录负责人、分支/配套 SHA、状态和下一步；本地 checkout 绝对路径、会话 ID 与机器信息只留在未跟踪的会话记录中。
6. 并行工作使用独立 worktree。开始写入/提交前核对当前分支、HEAD、dirty 和已约定文件归属；有归属冲突先串行移交。普通“会话 ID＋时间”标记文件只可作提示，不是互斥锁，不据时间戳自动夺取，也不将其写入仓库跟踪文件。

完成标准：任何安装/权限结果都能追溯到具体组件组合；旧包问题有明确适用版本；工作树没有混入其他会话的修改。

### A2. 补齐 CI 覆盖与可下载产物

文件入口：各仓 .github/workflows/ci.yml、release.yml；Launcher 为 .github/workflows/native.yml。

1. Core 的 push/PR 触发补上实际集成分支 competition/opc，并提供能对指定 revision 运行的验证入口。Executor 已声明此分支但当前提交没有运行记录，先检查工作流是否被禁用、触发与推送记录，再修真实原因，不能重复添加同一配置。
2. Launcher 已核对的运行中三平台构建/测试成功，失败在上传产物，日志原因为 Actions 存储配额耗尽。将 A2 分成 A2-code（仓内工作流/打包）与 A2-ext（账户存储）。A2-ext 由具有仓库/组织计费或产物管理权限的维护者负责；开发执行者只准备使用量、保留建议和受影响产物清单，不擅自删除存量产物或调整费用。维护者确定处理方案后重试候选上传，不删检查、不吞失败。
3. 产物归档包含可执行程序、native-control 全部依赖及许可证文件；增加一条“从归档解压后启动并定位 helper”的验证，不能只运行源码目录中的程序。
4. 构建成功后必须执行当前工作树 BetterLeaks --redact；命令失败、扫描器缺失或有发现均阻止该检查通过。

完成标准：A2-code 以源码检查和本地候选归档验证完成；A2-ext 未解决时明确为外部阻塞，只阻塞远程产物交付/发布门禁，不阻塞 A0/A3/B/C 开发。最终发布必须取得指定 revision 的完整远程结果及可下载产物，不能把局部完成标成 A2 整体通过。

### A3. 跨仓契约测试成为门禁

入口：Facet scripts/test-contract.mjs、scripts/contract-fixture.mjs、packages/api-client/src/contract-shape.test.ts；Core HTTP 配置选项响应；双方 CI/release。

1. CI 检出本仓候选及对侧完整 SHA；分别锁文件安装。对侧 SHA 使用明确维护的配套值，跨仓变更可以显式指定候选值，不能自动追随浮动分支。
2. 保留现有真实 Core/SQLite fixture，运行 pnpm test:contract <Core checkout>。Core 改动也执行候选 Core＋指定 Facet 组合；先不引入共享 runtime 包或全接口生成器。
3. fixture 选定一个模型，配置固定压缩阈值及模型级/Provider 级来源。通过真实 HTTP 查 models，按 model_reference 找到它，断言 automatic_compaction_threshold_tokens 的存在、number 类型和精确值，以及 compaction_threshold_source。
4. 增加一例缺失字段或错误类型的负向验证，确保检查真的能发现消费者所依赖的破坏。源码检出失败、fixture 启动失败、连接失败直接失败，不走普通测试的 skip。
5. 发布组合再检查 Core/Executor 协议号与换行规范化后的 proto 摘要；保留运行时不兼容阻断。

提交边界：合同 fixture/断言一块，CI 接入一块。验收输出必须包含双方 SHA、实际执行数和失败原因；普通 Facet CI 的绿灯不能代替本项。

### A4. 依赖循环与归属规则

在现有 ESLint 配置上增加适用的运行时循环检查；先校准 NodeNext .js 到 .ts 的解析及 Facet workspace 别名。正向夹具引入循环必须失败，纯类型循环必须通过，无法解析不能算作无循环。仅覆盖当前源码，排除生成物和历史归档。

Launcher 的 Node sidecar 检查真实 TS 依赖；Rust 使用现有 Cargo crate 依赖约束，并检查新模块是否反向依赖 UI。不要对 Rust 套用 JS 规则，也不引入仅为统一工具而存在的 ESLint 全仓风格整改。

每次 D 批次迁出功能时，约定该功能的新 handler/投影进入对应模块，原入口只装配；不设文件行数阈值。存量循环若存在，先列出具体环和影响，再决定是否阻塞这次提取。

## 3. 批次 1：安装、配对与权限闭环

### B1. 将持续配对审批接入原生 Launcher

准确入口：Manager.report() 调用各组件的 #status()，后者调用 approvePending；Rust 定时刷新仅调用 Inspector。GUI 主线程之外已经有后台 OS 线程，但该线程的 current_thread Tokio runtime 内同步执行 control::run 的管道读取/child.wait，会阻塞这个后台 runtime。仅分开消息队列不能使同一 runtime 上的审批任务继续运行。

B1a 用 A0 复现操作结束后新配对、长管理动作中配对，记录失败原因，再比较三条路线：

| 路线 | 首轮判断 | 后续职责 |
| --- | --- | --- |
| 原生 Rust 审批 | 最终目标；需重证文件锁/CAS/撤销互操作，首轮不默认承担此移植风险 | 放到 G0，只替换审批引擎。 |
| 一次启动的常驻 Node 审批进程 | 首轮推荐；直接复用 pairing.ts/pair-lock.ts 及已覆盖规则 | B1 交付，达到 G0 等效验收后删除。 |
| 每轮短进程轮询 | 不采用；增加反复启动开销和生命周期碎片 | 不作为运行时自动降级分支。 |

B1a 交付记录包含实测启动/空闲开销、当前依赖、互操作验证成本和选择理由，不预先编造“半天可完成”等工期。若复现证明已有另一条审批通路，先修真实断点，避免重复增加服务。

B1b 定义一个归管理实例所有的 PairingService 生命周期，使用当前安装根和 generation。首轮由拟新增 src/pairing-service.ts 常驻调用现有 approvePending，Rust 管理后台只负责启动、停止、健康和错误事件。它不执行安装/更新；IPC 不传递凭据正文。GUI 与未来 serve 复用相同所有权，G4 仅增加宿主入口，不再转移审批职责。

B1c 将同步 control::run 移到 spawn_blocking/等效专用执行上下文，明确保留单一管理消费者 await 该 JoinHandle 完成，再取下一管理动作；独立审批任务不排入该队列。不得 spawn 后丢弃 JoinHandle 并继续消费第二个管理动作。单消费者本身就是首版互斥机制，不额外叠加 Mutex；所有入口统一经过它，不只依赖按钮 disabled。现有 Node withComponentLock 只是进程内 Set，不能跨短进程保证互斥。

审批只在配对写入时持有短文件锁；Start 等待审批时不能持有审批所需锁。配置迁移/切换根时停止新审批调度，等待已开始原子写完成后切换，旧 generation 事件丢弃。保留现有管理器实例锁；G4 多宿主时统一同一实例准入，禁止 GUI/serve 同时管理相同安装。不要把现有 UI State 的 Mutex 持有到子进程结束。

常驻审批接通并验收后，删除 #status 的隐式审批调用；独立 smoke 显式启动/关闭 PairingService。worker 异常退出要显示审批不可用，不静默改走另一实现或无限重启。退出时停止自己拥有的 worker，组件仍按原退出规则继续运行。资源统计包含该常驻进程，不以 GUI 内存替代总量。

验收：空闲和启动等待期间申请、两个同时提交的管理动作、直接绕过 UI 的调用、审批与撤销竞争、根切换、确认响应丢失、异常退出、重启和损坏文件。管理动作实际不重叠，审批仍能前进，撤销 tombstone 不复活；G0 使用同一组端到端场景。

### B2. 配置初始化与安装包完整性

Core 改动入口：src/entry/run.ts、node.ts、bun.ts、src/config/runtime.ts；拟新增 src/entry/init.ts。Launcher 入口：src/component-config.ts 的 bootstrapConnectivity、src/install.ts 的候选校验、src/manager.ts 的 update/start。

1. 增加 lens-core init 命令，由 Node/Bun 共用 run 入口解析。现有 package.json 的 lens-core → dist/entry/node.js 映射可保留，不需要另造 bin。明确 init、--help 和未知参数行为：help 不启动服务器；未知命令非零退出；init 的可选 --config 目标沿现有配置根规则解析。初始化只从包内模板独占创建缺失配置；已存在返回 already_exists，不重写内容。
2. init 只保证结构初始化，不宣称 Provider 已连接或 Core 已就绪。缺文件启动错误附可执行的 init 提示；JSONC/Schema 错误返回字段路径，保留原始错误分类。
3. 打包检查验证模板实际进入发布包。Launcher 在候选激活前验证 Core/Facet 必需模板；缺失时保留旧安装并报告 package_incomplete，不生成空对象加连接字段的骨架。
4. bootstrap 成功后准确区分“包已安装”“配置已创建/已有”“尚待模型配置”。Manager 不能丢弃 bootstrap.detail；失败结果必须说明包是否已落盘，避免重复安装或虚报就绪。
5. 新配置按现有权限策略写入；已配置的 Provider、路径、凭据引用和数据不被安装流程覆盖。重新执行 init、Update、Start 均不能重置用户配置。

Launcher 首轮继续使用既有 bootstrapConnectivity 从已安装包复制模板并补连接字段，不额外启动 init 子进程。两条入口共用模板与同组结构验证样例；组件安装目录是明确的配置根。后续若改用 CLI，必须在单独提交定义参数/机器输出合同，不能在这里默认传入尚不存在的 flag。

验证：空目录、已有文件、并发初始化、模板丢失、模板无效、只读目录及重试；从打包产物运行而非直接运行 src。Core 用新 CLI 定向测试；Launcher 扩展 component-config.test.ts 与 install.test.ts。

### B3. npm 上下文与失败诊断

入口：src/registry.ts、preflight.ts、install.ts，以及现有 npmInvocation 与 npm-invocation.test.ts。

1. 为 registry 查询显式传入组件操作上下文，包含实际 cwd 和 prefix；安装进入 stage 后继续使用现有 .npmrc 链接和相对路径语义。预检查不能在 Launcher 工作目录查询另一套配置。
2. DNS 探测仍可作为低成本诊断，但文案只表示“域名可解析”。真正安装结果以 npm 返回为准；不要因网络预检查失败就阻止缓存可完成的安装。
3. 对 npm 标准错误分类：配置/URL、DNS、连接/TLS、认证、包或版本不存在、权限/磁盘、超时；保留经过脱敏的可执行建议。不要把全部失败改写成 registry 不可达。
4. 原生设置页提供当前有效 registry 的脱敏值和配置来源、打开对应配置文件的入口；不提供任意 npm 命令拼接框，不把认证内容复制进界面日志。

B3a 为第 1–3 项，保留在首轮：原反馈已存在镜像/安装问题，不能以“当前尚未再次复现”为由省略上下文一致性。B3b 为第 4 项的完整配置 UI，可在用户已能通过明确诊断与已有文件入口恢复后延后；两者分别记录完成状态。

验证：用户级与组件级 .npmrc 优先级、相对配置值、含空格目录、stage 安装、离线缓存、401/403/404/版本不存在；探测与实际安装可观察到相同配置来源。

### B4. 模型配置和首次连接

入口：Facet packages/ui-core/src/SettingsModels.tsx、config-diagnostics.tsx，Core src/config/schema.ts、runtime.ts 与模型适配器。

1. contextWindowTokens 使用必填正整数校验；空白时直接标注字段错误，不再删掉字段后提交。验证小数、零、负数、超安全整数；服务端保留最终校验。
2. Adapter、Base URL、模型标识及推理档位放到同一步；Base URL 保留用户配置的路径，不自动拼接或删除 /v1。适配器不兼容、认证失败和模型不存在分别展示。
3. 区分配置文件值与运行时有效值，展示继承来源和 pending_restart。移除把旧 programmaticToolCallingSupported 标记当成本地 PTC 开关的交互，历史配置保持可读。
4. 首次引导复用已有 Provider/Model 编辑器；保存通过现有配置摘要 CAS，冲突要求重新读取，不覆盖其他客户端刚保存的配置。
5. “连接检查”与“发送第一条消息”分开：可用无生成操作验证时不隐式发模型请求；真实首条消息由用户操作产生并显示实际结果。

验证：表单与 Core Schema 对同组合法/非法样例一致；错误定位准确；旧配置编辑后无无关字段丢失；缺角色模型时能到达修复入口。

### B5. 恢复原生管理所需的入口

入口：crates/launcher-app/src/app.rs、backend.rs；复用组件自身 JSONC 配置、身份接口和 Pair v2 协议。

1. 先完成安装引导需要的结构化连接配置和状态说明，Config 打开文件仍保留为高级入口。模型配置优先在 Facet 管理，不在 Launcher 再维护一套模型数据库。
2. 配对页显示申请、状态、来源、范围、组件已应用版本；批准、撤销、恢复分别是独立动作。首轮写入与 B1 一致，复用 Node 的 pair-lock 与原子写入，在锁内按读取摘要做 CAS；Rust 负责服务与管理操作生命周期。G0 再统一迁移原生写入边界，不把进程托管算作 Rust 锁实现。恢复需要界面明确选择目标，不在自动审批中隐式执行。文件 revision 与组件应用状态分别展示；缺乏真实回读证据时明确标为待确认。
3. 远端 Executor 的地址、信任材料和连接诊断恢复为可操作流程，证书生成/更换与信任变更明确区分。恢复公开证书的未生效、已过期及 30 天内到期提示，提示不自动更换证书或信任。保留主机名校验，不以关闭 TLS 验证修复连接。
4. 配置表单保存使用读取时的摘要作并发校验，保留 JSONC 注释与非本次字段。配置不存在应回到 B2，不能由表单另生成不完整格式。

分成 B5a 本地首次使用必需的连接状态、等待原因、撤销/恢复和已有配置入口，及 B5b 远端 Executor、完整字段编辑和证书管理。B5a 在首轮，B5b 独立交付；如果当前验收目标是远端部署或声明替代旧 Launcher 全部能力，B5b 随即成为发布前置，不能延期后仍宣称功能等价。

验收：本地用户能沿明确入口完成配置/恢复，已配对旧安装可查看与撤销；B5b 另外验证远端与证书流程。不在同一提交加入完整插件/服务框架。

### B6. 真实配套安装与权限验收

至少包含下表，复用同一隔离安装夹具，避免安装线和权限线各建一套测试。

| 场景 | 必须观察到的结果 |
| --- | --- |
| 干净目录安装并首聊 | 候选包完整；配置、配对和模型就绪后完成一条消息。 |
| 旧数据升级 | 配置、数据库、文件历史和有效配对保留；协议不兼容在启动前/握手时明确拒绝。 |
| 组件先起、浏览器后开 | Launcher 空闲时也能处理已确认新申请。 |
| 刷新/重启 | 有效主体自动重连，不重复手工配对。 |
| 凭据丢失 | 不借同名设备或指纹取回旧权限；明确恢复后连接。 |
| 项目越权 | 列表、上下文、Artifact、事件流和执行均受真实归属约束。 |
| 排队后撤权 | 派发前再次拒绝，不能只在入队时验证。 |
| 执行中撤权与断连 | Core 停止新派发，Executor 收敛到已确认或租约失效，未确认状态保持可见。 |
| 执行后连接失败 | 不重复执行非幂等副作用；用计数文件等隔离副作用验证恰好一次。 |
| Executor 重启 | 旧启动实例的 Grant 失效，重新配套授权后工作。 |
| Windows 完整性标签 | 从实际候选产物与正常解压路径验证单实例锁、配置与临时文件创建；接收并复测正在进行的排障修复。 |

先用 A0 的真实组件＋隔离模型 fixture 重复运行本地矩阵，真实 Provider 另记。首轮公开声明限于已完成的本地安装/升级范围；远端 TLS 及管理兼容随 B5b 加验收，未完成不能标成全部权限/全部平台通过。发布授权和公开包复测是独立动作。

## 4. 批次 2：已有功能的具体补齐

### C1. 处理不会生效的设置

与 C6a（复用现有数据展示状态/错误原因）放在同一用户可见发布批次，但保留独立提交和测试。C1 的假开关应尽早修正，不因 C6b 提示来源元数据尚未设计完成而等待，也不把两种责任强行并为大组件改造。

先修改 SettingsTools.tsx 与 local-preferences.ts：去掉只写浏览器偏好的 eager/deferred 操作，改为展示服务端返回的实际 load_mode；已有本地值不再覆盖显示。用户控制采用现有 Load/Unload，并明确与授权不同。此版不为保留开关而新增全局加载模式配置。

SettingsModels.tsx 移除误导性的旧 PTC 开关；对 capabilityInput、contextProjection 和旧保留尾部字段，显示 CONFIG_NOT_IMPLEMENTED/固定行为及其来源，不再提供貌似生效的普通编辑入口。可读取旧配置，不能静默丢字段或阻止所有其他配置保存。

验收：刷新、第二客户端和下一次模型请求看到的实际状态一致；旧偏好不覆盖后端值；修改有效配置仍能成功。测试集中在设置组件及现有配置诊断，避免为删除开关创建大量测试。

### C2. 项目级持久 Skill 禁用

现有入口：src/runtime/skills.ts 的 skill:<name> 标识、projects.ts 的 refreshSkills；server.ts 的 agentDefaults/refreshCapabilities；AgentRuntime.createSubagent；Store 能力分配与加载；CallRuntime 执行。

建议数据与接口：新增 project_disabled_skills(project_id, capability_id) 表，联合主键、项目级联删除。沿用当前稳定的 skill:<name>；首版不同时做 glob 和跨目录优先级。新增项目 Skill 设置读写路由，写入 disabled_skill_ids 与 expected_project_revision，按 project.write 授权并校验真实项目；用现有项目 revision 做 CAS。

写入流程：校验 → 同一 Store 事务更新禁用集合和受影响 Agent 分配/加载状态 → 提交后刷新该项目运行时目录与快照。复用现有 revision、context 更新及事件机制，不直接 SQL 删除后绕过可观察状态。UI 放在项目设置，合并“发现的 Skill”和“已禁用但暂未发现的 ID”，后者仍能解除禁用。

生效点必须覆盖：扫描后的可用集合；新 Agent 默认和显式分配；Refresh；手动加载；Fork 复制；模型/用户直接调用；PTC 已冻结工具在实际派发前的检查。统一通过一个具体的 Skill 启用判定复用，避免每处另写条件。禁止项返回可理解的 SKILL_DISABLED。

禁用后不再注入新的 Skill 指令和允许再次加载；已有历史消息中的内容保留，不能承诺模型忘记已经看到的文本。启用只恢复可发现/可分配状态，不伪造一次已完成的加载。

验收：禁用→刷新→重启→新建→Fork→直接调用/PTC 均不绕过；另一项目不受影响；并发修改冲突；目录暂不可用时禁用状态仍持久；删除项目清理设置。扩展 test-skills.mjs 和真实 HTTP 合同，新增配置页定向测试。

### C3. 最大 Subagent 深度

推荐项目级 max_subagent_depth，根 Agent 深度 0，值 0 表示禁止创建子 Agent；新项目默认建议 4。值和作用范围在界面显示。既有深层树不被删除，之后的创建必须满足当前上限；降低上限不取消现有运行。

建议将字段放入 projects 的持久化模式及项目更新合同，沿用 expected_revision。Store 增加读取项目深度上限与计算父链深度的具体方法，在共同 #insertAgent 入口强制检查，覆盖普通 createAgent、createSubagent 和 Fork。Fork 是复制当前层级，不是自动加一层；超出新上限的旧节点派生行为明确拒绝。

AgentRuntime.createSubagent 在花钱做 compact 前先检查一次；落库事务再检查当前值，防止压缩期间上限被调低。错误建议 SUBAGENT_DEPTH_EXCEEDED，返回 parent_depth、requested_depth、max_depth；工具和 UI 共用语义。不要只从角色列表删除 subagent_create。

验收：根/边界/超限、HTTP 直接创建、工具创建、compact 前拒绝、compact 期间设置变化、Fork、重启持久、不同项目上限。现有父子归属检查继续执行；活跃数量限制留为独立项，不用并发槽冒充。

若随后增加活跃数量治理，单独配置 max_active_subagents，先确定统计范围是项目还是父 Agent，以及 QUEUED/WAITING/RUNNING 的计数规则；准入和计数更新在同一事务中执行，只有终态确认后释放名额。测试并发创建不能超额，重启能重建计数；它不改变本项的深度定义。

### C4. 消息旁的上下文 Fork

入口：ChatView.tsx、ContextPanel.tsx、OperationsContext.tsx、api-client routes；现有 POST /api/v1/agents/:agent_id/context/fork。

先确认聊天数据到完整 TurnGroup 的映射；缺失时复用现有 turn-groups 查询或增加明确字段，不从消息索引推算 ID。在完整、可分叉且未锁定的组上显示按钮；点击前读取当前 context revision，携带 through_turn_group_id、expected_context_revision 和新名称。冲突只刷新边界并提示，不自动在新边界重试。

成功后按返回 Agent/Session 导航，刷新对应项目任务树和会话范围。界面标注工作区共享；不在此动作中创建 Git 分支。重复点击在请求未完成时禁用，失败保留原会话和用户草稿。

验收：根 Agent 分叉、子 Agent 分叉、未完成组、锁定组、并发 revision 变化、分页历史、项目切换和失败重试；原会话与文件状态不被 Fork 改动。

### C5. 文件回退预览和执行

入口：OperationsCalls.tsx、消息工具结果、Core /api/v1/calls/revert-preview、Executor src/history.ts 及已有 revert_call。

从所选 Call 或消息中取得真实 call_id/workspace_id。现有预览要求同一 Workspace；选择跨工作区时拆成明确的分组预览，不把多个执行端包装成一次原子回退。展示文件列表、before/current/target 差异、可回退/冲突/缺历史/状态未知。

当前 DescribeCallHistory 已确认只有 calls/conflicts/files，files 表示 restored/deleted，没有差异正文；Core describeCallHistory 的第四个 false 是 full_access，不是“是否包含内容”。先接现有列表/冲突/回退，再做第二个配套提交增加正文预览。

第二步扩展现有 DescribeCallHistory 请求的可选 preview_path，只允许选择该次回退模拟得出的路径；返回 current_hash、target_hash、current_text、target_text、binary、truncated 等有界预览。文本总量初始建议硬限制 256 KiB，二进制只展示摘要；不开放按任意对象 ID 读取历史内容。Core 的 revert-preview 增加对应可选参数和响应 Schema，Facet 在选择文件时读取并渲染 diff；新旧返回必须能区分“不支持预览”与“空文件”。

同步两份 proto、Executor 处理器、Core 客户端、版本/摘要及跨仓测试，以配套 RPC 版本交付。读取仍使用 file.read、工作区和控制文件保护，不启用 full_access 来绕过。提交回退时仍由 Executor 重新检查内容哈希，预览不是锁；冲突不提供默认强制覆盖。

通过现有 Call 执行链提交 revert_call，受目录范围、权限、审批和审计约束。UI 直接请求与模型能力分配是两件事：不为给用户按钮而默认给所有 Agent 该能力。展示 COMMITTED、ABORTED、UNKNOWN 的实际结果，部分失败时不假报全部恢复。

验收：单文件、多文件、预览后外部修改、第二文件失败、缺历史、跨工作区、撤权、再次回退；终端/MCP副作用标为不在本次覆盖范围。

### C6. 请求解释与恢复入口

C6a 只使用已有字段给用户状态和恢复入口，安排在 C2/C3 和纯结构提取之前；C6b 再补真正缺失的 provenance 数据和对应合同。

优先复用已有 Calls、Context、Attempt、诊断和审计数据，在消息旁给出模型/路线、提示来源、工具及审批结果、压缩影响和文件改动摘要，详情链接到已有页面。错误状态附下一步：修改配置、重新配对、检查执行端或刷新冲突数据；不要将底层 ID 当作主操作入口。

若缺提示来源，增加结构化 provenance 元数据：来源类别、配置层、摘要/指纹、是否实际注入；不默认复制全部敏感提示。用于界面的字段必须与真实编译请求一致，不能从配置推定实际使用。

验收：用户能从一条消息解释使用了什么模型、工具为什么被拒绝、是否发生压缩、如何恢复；数据未知时显示未知，流式中与最终状态一致。

## 5. 批次 3：结构提取的具体改法

这五项对应原方案中的 HTTP、Facet、Store、Agent 四块，Facet 拆成两个独立交付。A3/A4 已覆盖另两块。每项只提取既有行为，功能修改放在独立提交。

### D1. Artifact 路由注册

拟新增 Core src/http/routes/artifacts.ts，导出 registerArtifactRoutes。迁入 server.ts 当前连续的三条 GET：列表、metadata、内容。server 在原位置调用，继续传入原 route 注册器；新模块只接受 Store/ArtifactStore 读取能力和实际使用的项目/参数/分页解析依赖，不接收整个应用容器。

当前下载行为是读取 Artifact 字节，设置类型、accept-ranges、基于 sha256 的 ETag，再按 byteRange 返回 200 或 206。原样迁移；只被这三条路由使用的 range helper 随同迁移，共享解析器仅在确有多个调用者时提到中立模块。新模块不反向导入 server 的运行时代码。

验证同一 fixture 在迁移前后的路径、Schema/OpenAPI、未授权/跨项目错误、分页游标、metadata、全内容、首尾/后缀 Range、非法 Range 416、内容头与 ETag。不要顺手新增条件缓存 304 或改流式下载策略。

### D2. 项目和工作区切换协调

拟新增 Facet packages/ui-core/src/use-project-switch.ts，将 App.tsx 的 applyProjectSwitch、activateProject 及直接关联的工作区/任务导航协调移出；参数显式包含 client、queryClient、sync 与现有导航/偏好操作，不建立 surface registry。

固定顺序：保存旧 scope → 切换 client scope → 发起旧 scope cancelQueries → 在该 Promise 的 finally 中 removeQueries；保存偏好并调用 reconnect 保持当前独立时序，不能改成等待 cancel 完成才重连。删除旧缓存时绑定捕获的旧 scope，不读取已经变化的新值。

验证 A→B 快速切换、A→B→A、取消失败、旧查询晚返回、同项目换 Workspace、已删除项目、任务导航和重连。检查不会删除新 scope 缓存或重复建立订阅。

### D3. ChatView 查询和流式收尾

先提取 use-chat-data.ts，保留原 query keys、分页顺序、enabled 条件及 readRoute 元数据，返回视图实际需要的数据。再提取 use-chat-stream.ts，持有当前 attempt buffer 订阅和收尾判定；局部渲染状态及消息窗口先留在 ChatView。

acknowledge(stepOutput) 先执行；只有正式输出已同时出现在所需消息/上下文集合，或失败输出已确认时 release。流关闭事件本身不能释放；查询错误也不能伪造“已落盘”。对后台 Agent 的回收继续使用现有同步控制器责任，不能全部挪到挂载中的视图。

验证流先结束/查询先完成两种顺序、查询失败、失败重试、取消、切项目、组件卸载、后台会话、草稿、翻页锚点和读屏通知。无参数 invalidateQueries 的收窄单独测请求数量后处理，不与本提取合并。

该后续优化先记录每种写操作前后发生的请求数，再按实际受影响资源/项目 scope 精确失效 query keys；保留同步事件触发的必要读取。逐个替换无参数调用，比较请求数、缓存一致性和界面更新，不一次性全局关闭刷新。

### D4. Result 纯投影

拟新增 Core src/store/projections/result.ts，提供接受已读取 Result 数据的纯函数。Store.resultDocument 仍调用一次 getResult 完成所有权与访问热度，再调用投影；函数不读数据库、不写事件、不持有 Store。

输入类型用现有 Json/领域类型或一个只描述当前读取字段的局部类型，不引入 Repository 接口。保持 id/result_id、call_id、text/structured、artifact_ids、truncated、payload capture/stored/view、created_at 的原映射，包括 null 和数组语义。

扩展 scripts/test-results.mjs 的实际缺口；断言相同响应、跨项目拒绝、读取没有额外业务 revision/事件。Store 构造函数、completeCall 的事务、includeResult 的上下文写入和 Artifact 热度保持原位。

### D5. Agent 请求 frame

拟新增 Core src/runtime/request-frame.ts，只接收已经解析的模型、工具定义、推理参数、输出预算和 Provider 可见配置，返回原 request frame。纯函数不访问 Store、模型 SDK、时钟或 mutable cache。

#sample 保留 preparedByModel、compiledByModel、pending 输入、projection decisions、候选模型循环、重试/取消/撤权、压缩与 Attempt 持久化。提取前先固定当前 frame 字段含义，避免改名时改变省略字段与 null 的区别。

沿现有 test-cache.mjs、test-model-retry.mjs、test-context.mjs 增补必要断言：同模型重试保留 compiled 对象复用；新 pending 输入使缓存按原条件失效；已有输出后失败不再付费重试；压缩后重新准备；取消和撤权都在原检查点阻止继续。首次交付不提取 attempt 生命周期。

## 6. 批次 4：存储保留与真实成本

### E1. 幂等记录过期，分两步交付

现状：Store.#ingressReplay 按 (client_id, key) 查表，再核对 operation 和 request_digest；#recordIngress 在业务事务内保存完整 response_json。直接 TTL 删除整行会使旧请求重新成为“首次请求”。

E1a 推荐先做安全的响应体清理：

1. 增加明确的响应过期/已裁剪状态，保留 client、key、operation、digest、scope、创建时间和最小结果引用。默认建议完整响应保留 30 天；这是初始产品默认值，实施时写入配置并展示。
2. 过期前原样重放；相同 key 不同内容仍为 409 IDEMPOTENCY_CONFLICT；响应已清理且相同请求返回明确的 410 IDEMPOTENCY_EXPIRED，绝不走正常执行业务分支。错误说明“原请求可能已经成功”，客户端不能自动换 key 重试。
3. 清理在现有维护调度中分批进行，保留业务事务内记录与并发重放的原子性。维护状态包含已裁剪数量和失败，不能把被删内容显示成空响应。
4. 对项目删除、主体撤销及恢复明确 tombstone 存活规则；只要旧主体仍可能通过认证，不能仅因原业务对象已删除就让旧 key 重新执行。

E1a 的完成范围是大响应体回收，紧凑的去重标记仍增长，不能把它宣传为完全有界。

E1b 若要完成整行有界清理，必须先引入可拒绝旧请求的合同：建议使用服务端持久化、单调前进的 ingress generation，并由握手提供。新变更请求携带 generation；服务端在查表前拒绝已退休代次。仅在某代次不再接收新请求、其在途处理结束且重放窗口关闭后，删除该代记录。需同步 Facet 和受支持客户端，旧客户端继续保留旧标记，或在明确的协议升级中拒绝其缺失字段；不能偷偷改变同一 HTTP 合同。

验证：同 key 重放、不同内容冲突、过期重复请求、并发清理、提交后响应丢失、进程重启、撤销恢复、对象删除，以及客户端不得自动换 key。E1b 另测代次轮换/退休，先将合同变更加入 A3 再启用整行清理。

### E2. Attempt 请求快照保留

入口：Store.modelAttemptInputs/getAttempt/listAttempts、model_attempts.request_json、存储维护与冷数据编码；Facet Attempt/诊断显示。

推荐默认：仅对终态 Attempt，保留最近 30 天或每 Agent 最近 100 条，满足任一保留条件就保留。额外固定保护每 Agent/模型用于请求比较的最新基线、最新诊断 Attempt，以及任何当前执行/恢复还引用的快照；基线保护使用 modelAttemptInputs 现有 kind='agent'、state!='PREPARED' 等完整筛选语义。先用查询确定保护集合，不能先删除再期待上层 fallback。

裁剪只清 request_json 大内容，保留状态、模型、usage、时间、错误、审计关联和明确的 request_snapshot_state/pruned_at。用现有 Json/冷编码写入空值并另设状态；不把真实空请求与“按策略裁剪”混淆。热 TEXT、冷 zstd BLOB 都能处理。

modelAttemptInputs 保持“最新诊断”和“同模型基线”不同查询语义。列表返回裁剪状态，详情给出原因与保留策略，不再假装内容损坏。任务删除仍走已有级联路径。分批维护使用有界行数/字节，失败可重试，不能阻塞请求进行全表解压。

验证：旧/新/活跃/失败 Attempt、跨模型基线、冷快照、重启与并发新 Attempt、保留任务、任务删除；裁剪前后缓存计划和下一次请求比较语义相同。

### E3. Provider 的 token、缓存与费用校准

复用 Attempt 请求/usage 和现有 cache diagnostics。采样记录模型/适配器、估算版本、预计/安全 token、实际输入/输出/cache usage、请求准备耗时及首 token 延迟。价格必须记录来源与生效日期，未知价格不记为零。

固定测试样本覆盖中文、代码、JSON、长空白、工具定义、图片和长上下文；每一模型用冷请求与相同前缀重复请求对照。先不调整预算安全系数，只输出误差分布、缓存命中与额外花费。真实调用前确定 Provider、已有凭据使用范围和费用上限，证据中只保留脱敏内容。

只有确认系统性偏差后才在独立提交调整估算器或已验证的适配器规则，保留历史估算版本。此结果是 F4 cache warming 的前置证据。

### E4. 未知 SDK part 与 Override 追加语义

未知 part：从受支持 SDK 返回形状或真实失败记录取得最小复现；确定它属于可透传元数据、可展示内容还是暂不支持类型。只有已识别、可保留语义的类型增加映射；仍未知时明确失败和诊断，不能 catch 后丢弃内容继续成功。

Override：先用现有 Context 测试记录 create/update/remove、范围、顺序和 revision 行为。推荐“修改已有 Override”保留同一标识并 CAS 更新；“追加一条”创建新条目且显式排序，不隐式拼接到旧字符串。新增入口时用预览显示最终应用顺序；如果当前语义已一致，本项以核验结果关闭。

原可靠性会话已完成的 Workspace ID 保留名/大小写及 sequence 恢复不重复开发；仅对新的可复现输入建回归。

## 7. 所有数据与合同变更共同遵循的顺序

本节具体适用于 C2、C3、E1、E2 及后续需要持久化的新功能，不建立泛化迁移框架。

1. C2 首次需要迁移时，在现有 database.ts 中集中实现一个具体的 migrateDatabaseFormat(database, fromVersion) 路径；C3/E1/E2只追加已命名的版本升级步骤，不能各自复制一套初始化逻辑。当前 openDatabase 先 assertDatabaseFormat，再执行 schema；直接把新表加入 STATE_TABLES 会拒绝旧库。应先按已识别旧版本校验其结构，再在事务中补表/字段及数据、更新版本、校验目标结构。保留小而明确的升级分支，不建设通用迁移注册框架。
2. 同步 STATE_TABLES、PAYLOAD_COLUMNS 及快照/重建、冷存储扫描实际涉及的列表；不应进入冷热压缩的标识列不加入 payload。新设置和 tombstone 不能在备份恢复后丢失。
3. 数据库版本取实施时的下一个实际版本，不在规划中预占。保留旧库备份与升级失败不半迁移的保证；旧二进制若不支持新格式必须清楚拒绝，不能假设 git revert 等于数据回滚。
4. 再更新 Store 方法与 HTTP request/response Schema、权限/项目解析、OpenAPI、Facet contracts-types 和 route catalog；有新增 mandatory 字段或破坏语义时明确升级协议，不用 TypeScript 强制断言掩盖缺失。
5. 最后接 UI 和真实 HTTP 断言。一个前端入口只有在后端校验、持久化和错误路径都完成后才开放，避免再出现“能保存但不生效”。

迁移测试共用已支持旧版本的最小数据库样例，覆盖一次升到最新、逐步升级、事务失败回滚、重复打开及快照重建。C2/C3 与 E1/E2 仍是独立行为交付，不为减少版本数字强行合并；已被运行/分发的中间格式必须有后继迁移，不能改写同一版本定义让既有数据库漏字段。只有两项确实共同开发、共同验收且没有对外中间格式时，才可在同一发布批次合并升级步骤。

## 8. 批次 5：新增功能的实施方案

原会话未确认所有候选都必须开发。本节仍给出每项实际改法和验收，不以“以后再研究”代替方案。建议首先做 F1、F2；有明确 Gemini 使用者时做 F3；其余按依赖推进。F4 必须等待成本证据，F8/F9 涉及新的跨资源语义，单独交付。

### F1. 空闲自动压缩

入口：src/core/host.ts 的维护调度、runtime/projects.ts、AgentRuntime 的现有 compact 路径及 Context revision 提交。新增 compaction.idle 配置，建议默认关闭，显式启用后初始建议空闲 10 分钟、上下文达到配置窗口约 70% 才候选；这些是可调整起点，不是实测最优值。

使用单个维护调度扫描空闲 Agent，不为每个 Agent 建永久定时器。候选要求无活跃 Run/Call、无待处理输入、Context 已稳定；复用现有完整工具交互边界和 compactor，不创建第二套摘要算法。

进入模型前获取原压缩互斥并再次检查状态；用户新输入使后台压缩取消或失效，最终 checkpoint 提交必须 CAS 检查 source revision。后台任务绑定明确允许它运行的主体授权，并在派发和提交前复查；没有有效来源时跳过，不能借用“最近管理员”。

同一 revision 每次空闲周期只尝试一次，失败标记和已处理 revision 持久化，重启不反复产生费用；首版不自动连续重试。UI 显示待执行/压缩中/已压缩/失效/失败和用量，手动 compact 仍可明确重试。

验收：新输入竞态、权限撤销、重启、无变化不重复收费、不同 Agent 并发额度、压缩失败和原摘要保留。测试用可控时钟和模型 fixture，真实收益由 E3 衡量。

### F2. 模型元信息补全

入口：Core Provider/Model schema、模型解析和配置选项；Facet SettingsModels。新增目录查询和“预览待合并字段”，保存仍走现有配置 CAS。

区分三类数据：Provider 可列出的模型 ID；可信目录的窗口/能力资料；用户手工覆盖。优先级固定为手工覆盖最高，已确认的目录值其次，未知保持 unknown。匹配以完整模型标识或明确维护的别名为准，不用模糊名称猜测推理/缓存能力。

保存来源、更新时间和版本指纹，更新只填缺失/用户允许自动维护的字段；显示 diff 后应用，不覆盖手工值。离线时保留最后成功目录并标明时间，连接和解析失败可见。

验收：同名不同 Provider、未知模型、目录字段变化、手工覆盖、配置并发修改、离线及无权限；元信息展示与实际 adapter 能力验证分开。

### F3. 原生 Gemini 适配

入口：Core config/schema.ts 的适配器枚举、runtime/model.ts 的模型构造、请求编译/流事件/用量和错误映射、manifests；Facet 适配器选择与字段；相关缓存/工具合同测试。

先用官方当前协议和实施时实际 SDK 定义请求/响应 fixture，再接一个完整纵向实现：文本与图片输入、推理与输出预算、工具声明→工具调用→结果返回、取消、流完成、限流/认证/上下文错误及实际 usage。保留 Provider 要求的原生上下文元数据，不能在通用消息转换中丢失。

Base URL/凭据配置沿现有 Provider 所有权；没有验证过的缓存能力明确关闭/未知。增加选项只在完整链路可用后开放。验收包括真实对话和工具回合；兼容协议可用不能替代原生验收。

### F4. Prompt cache warming

E3 先证明指定 Provider、模型、会话前缀的命中和节省。若净收益不足，本项以“不启用及证据”结束，不为了完成清单而持续产生请求。

若实施，配置默认关闭，并限定会话、最长空闲时长、间隔、请求数/费用上限和失败停止阈值。复用真实编译前缀及 Provider 验证过的最小合法请求；普通 ping 无法证明保持同一缓存。

每次调度前校验上下文/模型/工具 schema/权限与前缀指纹；变化就取消旧任务。新用户输入抢占；warming 的 Attempt 独立标记，不混进主对话，也不成为主 Agent 缓存比较的最新业务基线。

验收：有无 warming 对照、缓存读写 usage、总费用及延迟；达到上限或失败阈值停止。未知价格时不能声称美元费用上限已被执行，至少使用请求/token硬限额。

### F5. Skill 发现补强与项目规则

在 C2 稳定后分三次交付：先坏 Skill 独立隔离/同名冲突提示；再增加明确配置的额外根与排除规则；最后处理非共享远端 Workspace。

坏条目只保留该条上次有效版本并报告原因，其他条目正常刷新；工作区整体不可达时沿现有保留目录逻辑。发现元数据与已加载指令快照区分，源变化时提示重新加载，不悄悄改正在运行的请求。首版保留既有稳定 ID，冲突显示实际选中来源。

Skill 辅助文件列表明确区分样本与完整清单，返回截断标记；确需完整浏览时增加有界分页读取，不把所有附件自动注入模型。

远端发现通过 Executor 受控读取/目录列举完成，绑定工作区和 file.read Grant，遵守路径、符号链接和控制文件保护；只返回必要元数据和有界文本，不把本机路径字符串当作授权。同步两份 proto 与版本/摘要验证。

AGENTS.md 单独实现：按有效 Workspace 与当前操作目录确定层级，明确用户本轮指令、用户选定 Skill、项目规则和默认提示的优先关系；嵌套规则按路径作用域生效，不把一个工作区的深层规则注入所有工作区。记录来源与摘要并纳入请求缓存指纹；项目文本不能扩大运行权限，MCP 返回内容不自动提升为系统指令。

验收：坏条目不阻断全部、同名来源稳定、禁用不会复活、源变化刷新、跨工作区规则隔离、远端授权和符号链接；用户能查看本次实际应用的规则。

### F6. MCP stdio、发现状态与目录更新

第一步只做状态可见：在已有能力管理页区分配置存在、发现成功、已分配、已加载和本次尝试可用集合。工具搜索后新能力何时可用按照现有 frozen attempt 语义展示；不要承诺同一 PTC 程序搜索后立即任意调用新工具。

第二步在 src/adapters/mcp.ts 及配置 schema 增加显式 transport 区分。stdio 的 command/args/env 来自受管理配置，使用参数数组和独立进程句柄；启动位置明确是 Core 主机，远端运行另设明确 Executor 承载。限制启动/请求/退出时间，关闭时清理所属进程，脱敏日志；不从网络工具描述自动执行命令。

第三步再做目录刷新：重连/工具变更通知拉取候选集合，验证后原子替换；活跃 attempt 继续持有其快照，新 attempt 使用新集合，已移除工具在实际执行点明确拒绝。变更影响 capabilities digest 和缓存失效。

大目录先测实际返回量，再增加 limit/cursor 或 token预算；响应明确截断和后续读取方式。验收覆盖 stdio 启动失败、异常退出、超时、目录变更、冻结工具、搜索分页及权限拒绝。

### F7. gitignore guard、Shell 与 Bun

gitignore：先作用于递归发现/搜索，使用 Git 自身可验证的忽略语义处理嵌套规则与否定项；命令使用安全参数和 NUL 分隔。显式指定文件的行为单独定义并展示，不把 .gitignore 当作文件权限边界。目录授权始终先于读取，非 Git 工作区显示该功能不适用。

Shell：Executor 增加已安装 Shell 发现和用户选择的具体 executable；每个预设声明启动参数、环境合并和路径规则。command＋args 保持参数化，不把未经处理的字符串拼接成 Bash 命令。Git Bash/MSYS2 路径转换仅在选定预设下进行；cwd、输出限制、超时和撤权继续走同一执行授权。

Bun：先测试现有 Bun 入口、SQLite/原生依赖、打包资源路径、进程/信号、TLS 和日志；验证支持矩阵后才让 Launcher 选择运行时，并由组件 manifest 明确声明兼容项。失败返回具体不支持原因，不自动切换运行时掩盖差异。

验收采用隔离平台矩阵，分别验证 PowerShell/Git Bash/MSYS2 和 Node/Bun；交互终端作为额外能力处理 stdin/窗口尺寸/会话所有权，不混在“支持 Bash”按钮里。

### F8. /btw 独立侧问

建议首版语义：从主会话最近完整工具边界取得只读 Context 快照，创建关联的独立 Agent/Session 执行；主 Run 继续，侧问结果默认不注入主上下文。用户显式点击“引用到主会话”才创建新消息。

首版侧问只做模型问答，不执行工具：请求 frame 的 tools 为空，运行侧也拒绝该模式下的 Call 创建，不能只靠提示词要求不调用。继承发起者的当前项目授权，取消和计费独立，主 Agent 权限不能被旁路借用。

Facet 显示侧问卡片、取消、结果和引用操作。持久化关联仅指向源 Agent/revision 和结果，不另建执行循环。验收主流不中断、不含未完成工具交互、侧问失败不影响主 Run、结果不自动污染、撤权及时停止。

### F9. Git worktree 与整轮 Undo

Worktree 第一版：由 Git 工作区所在的 Executor 执行受控操作，验证仓库、分支、目标目录和占用，创建后登记归属和清理状态。清理前检查未提交/未跟踪文件、活跃进程、其他引用，默认拒绝有内容的强删。

Lens 当前 Workspace 归 Project 所有，因此隔离分支优先建立派生 Project 并绑定新 worktree；不重新增加 Agent.workspace_id。第一交付只实现创建/打开/状态/安全清理。之后再增加跨 Project 的上下文复制入口，分别校验来源读取与目标写入，重新建立目标运行授权；保留原有同项目 Fork 的语义。

整轮 Undo 依赖 C5：先将 TurnGroup 中副作用列成计划，分为可回退文件、不可逆外部操作和结果未知；停止活跃 Run 并等待文件事务收敛。按依赖逆序分组调用已有回退，逐项记录结果，不宣称跨工作区原子性。

只有明确成功的文件部分可标记完成；上下文恢复采用新的分支/恢复点并保留原审计。外部操作不自动“补偿”；存在不可逆或未知部分时显示未完整撤销。验收多工作区、冲突、部分失败、中断恢复、重复点击和不可逆操作。

### F10. 提示词编辑与插件第一版

提示词先做 C6 的实际来源展示，再开放用户系统提示、初始化提示及明确允许的压缩摘要提示等层；每层有预览、版本和恢复默认。内部权限检查不由文本开关替代，工具 schema/协议说明不允许任意修改后继续假称合同兼容。编译后的实际提示与缓存指纹必须同步变化。

通用插件推荐先交付声明式扩展包：manifest 描述版本、依赖、Skills/MCP/LSP 配置和声明的能力；安装预览展示将增加的内容、运行位置和权限，启用/禁用/卸载有明确所有权。先利用已有扩展通道，不加载可任意访问 Core 内存的代码。

只有出现具体无法表达的扩展需求时，再定义一个受控 hook 或 UI 扩展协议。任意模型流拦截、核心事务 hook 和前端执行脚本不纳入第一版。验收版本不兼容、包损坏、重复安装、禁用后新调用拒绝和卸载不删除用户数据。

### F11. 国际化、背景与界面承载

Facet 先完成中英文：将当前 language 偏好接到实际词典，提取菜单、配置、错误摘要、表单和无障碍文案；使用带参数模板与 Intl 格式化，不拼接已翻译碎片。语言变化立即更新界面并持久化；服务端错误码映射本地文案，原始详情保留可查看。Rust Launcher 已有中英文，补缺失文案即可，不重复实现。

背景图后置：用户选择本地图片，限定解码体积，存入客户端本地资源；设置遮罩/透明度和一键恢复，不影响文字对比度、主题与 reduced-motion。验收大图失败、资源丢失、主题切换和跨会话持久化。

桌面默认保留“原生管理器＋外部浏览器”。若产品需要内嵌聊天，先做独立、低权限 WebView 承载，限定来源、导航和会话，不将管理器文件/进程能力直接暴露给网页；内存目标重新测量。TUI 依赖 G4 的公共 CLI/管理库，只增加呈现，不复制第二套生命周期逻辑。

### F12. 部署、安全增强与目录策略

便携与系统安装模式同时明确：现有可选父目录布局保持；系统模式分别选择 config/data/logs 默认位置，界面展示实际目录。迁移要求组件停止，先复制并校验数据库/历史/配对材料，再切换安装指针，源数据作为恢复点保留；不因改目录名而隐式搬运。

离线一体包与在线安装分开分发：离线包内列明 Node/npm/组件版本、平台架构和摘要，使用同一候选验证/激活流程；在线模式继续复用 npm。增加离线缺依赖和旧包升级测试，不能把下载缓存当成正式离线包。

公钥持有证明只在需要绑定客户端实例时立项：增加挑战、nonce/过期、证明校验和受保护私钥存储，继续复用 Pair 状态与授权算法。DPoP/类似请求绑定需覆盖请求方法/目标与重放防护，不仅换一个 token 格式。

强制 mTLS 面向受控远程部署，先定义证书签发、轮换、吊销和客户端身份映射；它不替代项目/Run 权限。操作系统沙箱面向真实宿主隔离，按一个目标平台先覆盖子进程、文件、网络、环境和清理，再验证逃逸路径。企业账户/多租户只有在明确需要跨用户身份管理时设计；不从本机配对任务自动扩展。

## 9. Launcher 完整 Rust 迁移及桌面交付

### G0. 替换审批引擎，保持服务所有权

B1 建立的 PairingService 生命周期和管理实例准入保持不变。新增 Rust 配对文件操作，逐项对照 Node 的 schema/确认状态/有效期/revision/tombstone、锁、staging、reaper 和原子发布；用同一 fixture 做 Node写/Rust读及相反方向的互操作，并复跑 B1 全部场景。

只有等效验收通过后才在一个配套提交切换引擎并删除常驻 Node 审批入口及打包文件；切换期间不同时启用两个引擎，不在错误时自动回退到另一种写入者。G0 是实现替换，G4 的 serve 是新宿主，审批职责只定义一次。测量 GUI＋审批/管理进程总开销，达到条件后才能撤销“双栈过渡”标注。

### G1. 原生进程管理

将生命周期职责从 src/manager.ts、component-process.ts、platform.ts 迁到 launcher-lib 的 process/manager 模块，UI 仅提交命令和订阅事件。持久进程标识至少关联组件身份、PID 与启动实例/时间，不能仅凭端口或旧 PID 结束进程。

保留 Executor→Core→Facet 启动顺序及 readiness；失败阻止后续启动。Stop 是正常停机并等待真实退出，超时保持 draining/unknown，绝不自动升级为 Kill。批量操作逐项返回结果，根目录切换与操作互斥。

组件应能在 GUI 关闭后继续存在；Windows 的进程 Job 或 Unix 进程组由独立生命周期/收集进程按设计持有，不放入随 GUI 退出就杀进程的容器。迁移期间可以继续使用已验证的收集器，等 G2 后再移除。

验收启动即退出、占用端口、PID复用、管理端口先关进程未退、GUI关闭、重启管理器、停机超时和明确 Kill。以 Node 现有行为测试作为对照，不仅验证按钮变色。

### G2. 原生日志采集

用独立 Rust collector 模式接管 stdout/stderr，保持组件与 GUI 生命周期解耦。保留现有原始输出、ZLOG 格式、索引/冷却/保留和解码兼容；不把日志写入性能优化变成丢日志。

实现有界缓冲、顺序写入、失败可见和停止刷盘；展示只保留有限行，磁盘历史按现有规则读取。先用同一组测试数据交叉读取 Node写/Rust读和Rust写/旧解码器读，再接真实进程。

验证大输出、分片UTF-8、stdout/stderr并发、磁盘满、收集器崩溃、GUI退出和重启；内存测量包含 collector，不能只报告 GUI。

### G3. 原生安装、更新与恢复

将 install.ts、installation-switch.ts 的暂存/校验/切换/回滚迁入 Rust。npm 仍作为现有组件包管理器以参数数组启动；“Launcher 无 Node helper”不意味着 Core/Facet/Executor 不需要 Node。

继续保留 .npmrc 上下文、同卷暂存、配置/数据不动、journal、previous/recovered 候选、路径/junction 防护及组件操作锁。journal 各状态和崩溃恢复语义逐一对照，不重命名后就删除旧实现。

用故障注入覆盖安装失败、校验失败、切换各阶段中断、无旧版本首次安装、重复失败候选、断电后重启和只读权限。独立验证新安装与旧 journal 的兼容/明确拒绝行为。

G1–G3 各自完成真实包验证后才删对应 Node文件/依赖；最后检查 native-control 是否仍有调用，全部替代后再移除打包目录。

### G4. 无界面入口、系统服务与托盘

以同一 Rust管理库提供 status/start/stop/update 等一次性 CLI，输出明确退出码和可选机器可读结果；serve 仅承载 B1 已定义、G0 已替换引擎的管理/审批服务，不再重新设计所有权。GUI 和 serve 共用实例准入，不能各启动一个管理所有者。一次 start 结束后不会冒充后台服务仍在运行。

先选择一个实际使用平台做服务安装/卸载；建议按当前主要使用环境先验证 Windows，再做 systemd。服务账户、工作目录、凭据访问、日志、重启策略和正常停机明确；重启不得导致重复组件或自动复活撤销身份。

托盘复用同一状态源，提供显示窗口、打开 WebUI、组件状态、退出管理器和停止组件。关闭窗口和退出语义可见，退出管理器不停止组件；常驻审批是否随退出结束按当前管理器所有权显示。

验收无桌面启动、系统重启、崩溃恢复、重复启动、服务停止、托盘退出和正常停机超时。CLI/TUI/GUI不能各自维护互相矛盾的状态。

### G5. 原生发布与平台验收

构建产物从开发预览升级为有版本的分发：包含程序、运行期依赖和许可证，给出候选→验收→发布的流程。发布前用全新用户/目录从解压包运行；禁止依赖 current_dir 回退到开发目录来掩盖漏打包。

Windows、Linux、macOS 分别验证安装/升级、字体/中文输入法、缩放、键盘导航、屏幕阅读器、关闭/托盘和数据权限。构建矩阵成功仅证明构建与自动测试覆盖，真实桌面交互另有记录。

测量冷启动、空闲和安装/日志高负载时的 GUI、管理工作进程和collector总内存/CPU；保存测量条件和峰值。先完成等效能力，再判断完整Rust迁移和原先资源目标是否达到。

## 10. 明确的工单顺序、热点串行与交付节点

| 执行顺序 | 工单与具体产物 | 通过后才进入下一项的条件 |
| --- | --- | --- |
| 1 | A1：确认仓内方案/清单、配套 SHA、产物来源及文件归属 | 确认正确基线和独立工作树；领用任务和退出条件明确。 |
| 2 | A3：真实阈值合同断言＋固定对侧 SHA 的运行入口 | fixture 实际启动，正/负向断言生效。 |
| 3 | A0：最小真实组件夹具；A2-code 同步接入 CI | 就绪/退出/清理可重复；A2-ext 交维护者处理，不串行阻塞后续开发。 |
| 4 | A4：有限循环检查及解析校准 | 可与首次使用工作独立推进；在 D 批次开始前完成。 |
| 5 | B1a：复现空闲/长操作期间配对，记录三路线比较 | 默认选择常驻 Node 复用现有规则；需要更换选择时给出运行证据。 |
| 6 | B1b/B1c：PairingService、常驻 worker、单管理消费者＋await blocking job | 两个管理动作不重叠，审批在管理中及完成后都能继续。 |
| 7 | B2a：Core init；B2b：Launcher 包完整性与 bootstrap 结果 | 打包产物初始化幂等，缺模板不会出现虚假成功。 |
| 8 | B3a：统一 npm 配置上下文及失败归因 | 组件 .npmrc 与 stage 安装、离线缓存用例通过；完整 UI 属 B3b。 |
| 9 | B4：模型字段校验、配置 CAS 与首次连接入口 | UI/后端对相同输入一致，不保存无效模型。 |
| 10 | B5a：本地配对/连接/恢复入口 | 本地旧有效配对、撤销/恢复可完成；远端范围按 B5b 单独开工。 |
| 11 | B6：本地干净安装＋旧数据升级＋权限矩阵 | 有可重复首聊与本地关键权限结果；未测平台/远端如实保留。 |
| 12 | 配套版本候选与发布准备 | 此时汇合 A2-ext 的远程产物门禁；未解决则仅延期外部发布，继续独立开发。 |

首轮之后固定主顺序：C1 → C6a → C4 → C5a → C5b → C2 → C3 → D1 → D4 → D5 → E1a → E2。C5a 是现有列表/冲突/回退，C5b 是新增差异正文，不能为了等新 RPC 而延迟现有入口。C6b 后续补来源合同，E1b 等客户端代次合同窗口，F/G 独立排期。

App/ChatView 线：执行 C4/C5 前先判断直接改动范围；确需提取则串行完成 D2→D3→对应功能，否则先功能、再 D2→D3。禁止两个工作项同时改这些热点文件。Core 线：C2/C3 的 schema/Store/server 变更串行；D4/D5 等它们稳定后才进入，E1/E2 再随后。D1 即使可独立测试，也不能与正在写 server.ts 的 C 块在同一工作树并发。

| 交付节点 | 用户可见变化 | 该节点不应宣称的结果 |
| --- | --- | --- |
| M1：B6 本地候选 | 干净安装、自动配对、第一条消息及可操作错误；本地升级/撤销/恢复可复核 | 所有远端部署/平台已通过、整个 Rust 迁移已完成 |
| M2：C1/C6a/C4/C5a | 假设置消失，失败有下一步，消息可 Fork，文件可预览状态并回退 | 差异正文和整轮 Undo 已完成 |
| M3：C5b/C2/C3 | 可查看正文差异，Skill 禁用持久，递归深度受控 | Worktree 隔离或所有副作用可撤销 |
| M4：D 批次 | 既有交互保持稳定，关键回归由门禁覆盖 | 仅凭文件变小宣称性能提升 |
| M5：E1a/E2 | 有明确的历史保留/裁剪状态和存储维护结果 | 幂等标记完全有界或真实费用已校准 |

每完成一项即更新 task-checklist.md 的状态、验证、配套提交和下一项；部分交付保留子项，外部阻塞单列。规划修订不是软件任务完成，不能因写好了测试计划勾选验收通过。

## 11. 验证、提交与收尾

以下是已存在的验证入口；具体任务只选受影响项，新用例接入实际 runner。命令均在对应仓库运行，本文没有执行它们。

| 范围 | 现有入口与使用方式 |
| --- | --- |
| Core 静态/构建 | pnpm run typecheck；pnpm run lint；pnpm run build；成功构建后 pnpm run betterleaks。 |
| Core 定向行为 | node --import tsx --test scripts/test-skills.mjs；按任务追加 test-context.mjs、test-results.mjs、test-cache.mjs、test-model-retry.mjs、test-pairing-http.mjs 等已存在套件。 |
| Facet | pnpm run typecheck；pnpm run lint；pnpm exec vitest run 加实际受影响测试路径；pnpm run build:all；构建后 BetterLeaks。 |
| 跨仓合同 | 在 Facet 执行 pnpm test:contract，并传入本轮固定的 Core checkout。 |
| Executor | pnpm run typecheck、lint；node --import tsx --test 加受影响的 history/pairing/execution 测试；必要时 pnpm test；build 后 BetterLeaks。 |
| Launcher Node 过渡层 | pnpm run typecheck；node --test 指定现有 src/*.test.ts；共享管理边界变更运行 pnpm test。 |
| Launcher Rust | cargo fmt --all --check；cargo clippy --workspace --all-targets --features capture --locked -- -D warnings；cargo test --workspace --features capture --locked。 |
| Launcher 候选包 | pnpm run build（当前已串联扫描）；node scripts/smoke-native-control.mjs；需要同时补 B6 的完整 Core/Facet/Executor 配套流程。 |

每个实现块采用同一短流程：确认契约和调用方 → 补会失败的行为用例 → 实现最小纵向链路 → 跑定向检查 → 检查最终 diff/隐私/工作树 → 本地提交。纯机械提取主要依赖既有回归，不为了增加覆盖率写与实现一一对应的测试。pack 若触发 prepack 构建，也要满足构建后扫描要求。

提交只包含该块相关文件，不自动推送、合并受保护分支、发布或重写历史。跨仓任务记录完整配套 SHA，任何一侧尚未完成时不对外宣布功能可用。全量测试留在真正共享边界、候选发布及 CI 等需要覆盖的位置，不反复运行不受影响的成功检查。

每块交付记录固定写五件事：新增可观察行为；实际修改模块与合同；执行的验证和结果；未覆盖平台/外部服务；提交与下一个工单。遇到需产品决定的参数，使用本方案已经给出的建议值并明确标为待采纳设计；涉及不可逆数据删除、费用或外部发布时，先准备可审查结果，再按授权执行。
