# 首轮实施记录

日期：2026-10-31。状态：执行中。按 [方案](./development-plan.md) 和 [工单](./task-checklist.md) 推进；历史本地提交参见 [四仓提交追溯索引](./commit-trace.md)。本文件只记录可复核结果，不包含本机目录、会话标识或凭据。

## 固定基线

| 仓库 | 源码基线 | 组件版本 | 合同 |
| --- | --- | --- | --- |
| Core | 1af4dd283a95daf940fabffb968c14a50a3dae07 | 0.1.3 | HTTP 7 / RPC 13 |
| Facet | 82863d97c12f301faa863cbb651e49ad03f10837 | 0.1.3 | HTTP 7 |
| Executor | a87283e683e6dd34bc27229b5de67f4fefd22e68 | 0.1.3 | RPC 13 |
| Launcher | ee0ffe658777e8332136c6541f7565b22a830fcd | 0.2.0-dev | 原生界面与 Node 管理引擎 |

Core 实现分支从规划提交 4e207d3 创建，其软件源码仍是上表基线。四仓在各自独立 worktree 的 codex/lens-first-use 分支实施；主工作区不切换分支。

Core/Executor 换行规范化后的 proto SHA-256 一致：
f34827e6c0dbc507512b5b8440d8f5455f673824fb9fda9014279bad6feaaf96。
本地工具为 Node 24.16.0、pnpm 11.16.0。候选包摘要在产物生成并扫描后补录，当前不以源码结果代替产物结果。

## 责任与回读点

- Facet：A3 合同 fixture/断言和 Facet CI；之后继续 B4。
- Launcher 配对：A0/B1 审批进程、原生后台接入及相关夹具。
- Core 初始化：B2a 命令入口、缺配置诊断及定向测试。
- 集成：Core 配套 CI、Launcher 安装/npm 范围、工单记录和配套验收。

各完整任务块开始、提交前和发现新证据时回读方案与工单。Core 工作树内的 CLI 与 CI/文档按文件分工，暂存/提交串行协调，不暂存其他任务的文件。

## 已核对的执行结果

1. Executor CI 缺少运行记录的原因是工作流状态 disabled_manually。已恢复启用并读回 active；这不是一次 CI 成功记录，尚未对候选触发远程运行。
2. Core 新增配套 RPC 检查入口，对真实基线组合通过。隔离 CLI 夹具验证 LF/CRLF 规范化后相同协议通过，协议号不匹配和同协议号下的描述漂移均被拒绝。
3. Core 配套 CI/release 工作流已编写，通过 YAML 解析和关键依赖检查；尚未远程执行。默认对侧 SHA 为已存在的支持基线，候选可显式指定完整 SHA。
4. 新脚本 ESLint 通过。隔离检查最初受沙箱临时目录访问限制，随后在限定测试范围执行通过；没有修改工作区 ACL。

## 已提交任务块

| 工单 | 仓库与提交 | 可复核结果 |
| --- | --- | --- |
| A3 | Facet 8608671、8f60c4e；Core 22cb023 | 真实 HTTP 合同 12/12；阈值字段缺失/类型破坏均非零失败；fixture 不可用失败；配套 RPC 13 与描述摘要一致，版本/描述漂移被拒绝。 |
| B2a | Core 464ef8f | 共用 init/help/配置路径入口；10 个 CLI 定向测试；解包候选执行 help/init/重复初始化/自定义目标/错误输入通过，既有文件未覆盖。 |
| B2b | Launcher 7bf8416、f6d6aab | 缺模板候选在激活前被拒绝，旧安装/数据保留；27 个配置/安装测试；新增管理结果测试区分包已安装与配置失败，修正后重试保留自定义字段。 |
| A0/B1 | Launcher d922a51 | 常驻 Node worker 与 Rust 服务所有权；单管理消费者等待 blocking job；删除 report 隐式审批。Node 10/10、管理 13/13、Rust 17/17，真实 Core/Executor 配对 smoke 通过。 |
| B3a | Launcher 92c9047 | npm 查询和安装共用 cwd/prefix/scoped registry；域名解析不宣称联网成功；错误脱敏并分类。npm/安装 26/26，含真实本地 registry 的 401/403/404/ETARGET；相对 cache 和离线本地候选仍可用。 |
| B4 | Facet 01bc900、Core bafae3a | 正安全整数上下文窗口；JSONC/CAS；运行时值与待重启状态；旧 PTC 字段保留但不再提供假开关。19 个表单交互＋8 个相关诊断测试、Core 3 组边界测试通过。 |
| B5a | Launcher 9847461、b9e6e64 | 筛选设备快照、锁内文件摘要 CAS、批准/撤销/重置及原生设备页；真实 Core/Executor 拒绝旧凭据、重配并保留范围；实际窗口检查了列表和撤销确认。 |
| A2-code | Launcher 9664a6a、c551031 | 构建归档包含原生程序、三个 helper 及许可；解包后从独立工作目录运行 helper 和配对 IPC。Windows 双实例验证锁，修正冲突提示。 |
| B6 | Launcher db06fae、1744c6b、733178a、e29f11e | 实际候选进程完成首次消息、重启、重配、旧基线升级、项目隔离及真实 gRPC 权限生命周期；网络分区期间撤权和租约收敛 4/4。 |

B1 的实际组件 smoke 覆盖：无 worker 时延迟确认停在 pending；worker 启动后批准；真实 native-control 长管理响应期间审批仍前进；Core→Executor 激活；丢失确认响应重试；撤销不复活；worker 停止/重启后处理新申请。单次 Windows 测量为 ready 139 ms、工作集 58.1 MiB、1.5 秒空闲采样 CPU 增量 0 ms；这是一个样本，不是性能承诺。

B5a 回读修正：首轮与 B1 复用 Node pair-lock/原子写入，Rust 承担生命周期，G0 再迁移写入引擎。文件写入快照 applied=unknown，不能把落盘等同于组件已应用。

## 本地候选包

均为未发布的本地验证产物，同名版本不能替代源码与摘要识别。每个项目 build 成功后立即执行 BetterLeaks，启用 redact/stdlib 扫描当前工作树和新增文件，退出码均为 0；随后 pack 使用 ignore-scripts，不重复构建。

| 组件 | 源码完整 SHA | 包 SHA-256 |
| --- | --- | --- |
| Core 0.1.3 | bafae3ae72619b5a280fccbcdcb2197c8f0f67e5 | 1c568c76c4c7a8aadbd8f28ed7c1ae389a7fc70672d0f1122edc0eafe1e4ecea |
| Facet 0.1.3 | 01bc900aed1d12d83b3ec7b2c32cbf1bb039e6c9 | 80735eb3446156e8c0ac8f0f0006e4e7cc92ad1825cd6a1b82692f05b04f619d |
| Executor 0.1.3 | a87283e683e6dd34bc27229b5de67f4fefd22e68 | 4fbe470c97e1eed8d4e7d9a4010433c3f8f93e3b51c1d61bc167d8938c986454 |
| Launcher 0.2.0-dev Windows ZIP | c551031b0d71b1ae333d31993bd66954c1e2f3ec | 8ca4d3321d54a5fae4b98606310329f268d7b45eaeb63c52bbcfbbbdc37705bc |

Facet 包内 17 个文件与包输出逐字节一致，其中 7 个 UI 资源也与本次 WebUI 构建输出一致；包含 host 入口与配置模板。Windows ZIP 校验完整性并逐字节核对打包文件；从 ZIP 解压后验证了单实例锁和隔离配置写入。针对实测 Windows 锁错误码的提示修复已通过单元和双实例复测。

## 真实组件验收

- 首次安装、首聊、重启重连、显式恢复和同包重装均使用候选包及隔离模型服务。旧基线升级使用 Core 1af4dd2 和 Facet 82863d9 的本地构建；升级后消息、真实 Executor 文件历史和 Artifact 字节保持可读。旧包和候选均声明 0.1.3，此结果不代表任意历史版本或数据库迁移。
- 实际 HTTP 项目隔离覆盖列表、Context、Artifact 和 SSE；Executor 重启后旧 Grant 被拒，新 Grant 生效；命令副作用后真实 TCP 中断未触发重放。现有授权定向测试 33/33，Launcher Node 完整测试 136/136。
- 真实 Core/Executor 网络分区时，Core 显示撤权 pending 后 unconfirmed，正在运行的调用为 outcome_unknown，排队调用终止且没有副作用，新请求被拒；约 25 秒后 Executor 实际租约终止命令。恢复后新凭据可执行且旧操作未重放。此链路没有调用模型。
- 原生设备页显示真实筛选快照和文件 revision，明确标示组件应用状态未知；实际窗口检查了设备选择与撤销二次确认，变更结果由实际 IPC/组件测试覆盖。

## 后续批次

C1：Core 8f2588b69026ada01ee17cc2526e647d3b15606b、Facet b0188d173ccd90e70dbab6034c37baf3e16065ed。工具设置展示 Core 返回的 load_mode，移除无效的本地切换及旧偏好；Agent 仍使用现有 Load/Unload，读取状态失败时不误报未加载。旧 compaction 尾部字段被保留并由 Core 返回 CONFIG_NOT_IMPLEMENTED，说明当前固定阈值；UI 显示警告代码和来源路径。

验证：Facet 定向 33/33；Core 配置校验定向测试通过；双方 typecheck、针对修改文件的 ESLint 和 12/12 真实 HTTP 契约通过；Core、Facet WebUI、Facet host 分别构建后立即执行 BetterLeaks，均退出 0。C1 与 C6a 属于同一后续用户可见发布批次；本轮没有发布。

C6a：Core 3c3ea08ac826e3c39f8c1c6557b8cf3e8cd3f453、Facet 12027a77ef426fc0e746a562e4821dbd242485a3。消息详情按需读取已记录的来源 Step、模型尝试、投影、压缩尝试、调用与文件结果；以 Step 为粒度并标明分页，只有调用和结果均确认成功才显示文件变更。历史消息缺少来源 Step、请求详情未记录提示来源或结果未确认时显示未知；C6b 仍需定义和实现真实提示来源合同。可识别的模型、配对、执行端、权限、拒绝和冲突错误附恢复指引，使用现有 Trace/Context/Calls 页面。

验证：Facet 完整测试 263 通过、12 跳过，typecheck 与修改文件 ESLint 通过；Core 实际 HTTP 定向测试和配套 HTTP 契约 12/12 通过。Facet WebUI 构建后 BetterLeaks 扫描当前工作树及新增文件，退出 0。浏览器使用隔离测试数据库、模拟授权和合成数据，核对详情展开、文件结果、滚动、深色主题入口与 Calls 跳转；未调用真实 Provider，也未发布新候选包。

C4：Core eb9e10e9576d3130e7049f2277e997607df1e1de、Facet 215f65385abfdad1f7e69262812750e26826248c。Context 读取明确返回项目内真实消息项 ID、组状态及组内锁定状态；仅在完整且无锁的组显示 Fork，确认时重新读取 revision 和消息边界。根 Agent Fork 导航到新 Session，子 Agent Fork 导航到同一 Session 的新 Agent；冲突不自动重试，提交响应丢失时提示先检查已有结果。新 Agent 共享项目工作区，不创建 Git 分支。

验证：Core Context 完整测试 95/95，Facet 完整测试 271 通过、12 跳过；随后新增的响应未知与显式重试路径在 Facet 定向测试 11/11 中通过。两仓 typecheck、修改文件 ESLint、12/12 真实 HTTP 契约和构建后 BetterLeaks 通过。Core HTTP 测试覆盖分页、完整/未完成/锁定组、旧 revision、根与子 Fork、原 Context 和工作区不变；Facet 测试覆盖重复提交、切换项目/Session、冲突与重试。浏览器使用隔离数据实际创建根 Fork 并检查导航，另以校验失败确认原会话和未发送草稿保留；没有调用真实 Provider 或发布新包。

C5a：Facet 0be8be302c896de0d3ab49d38216ab944c1c8260、Launcher f76a963915349251ff4e874bc515fd8260cd188a。Calls 界面对已加载的文件操作按 Workspace 分组，分别调用现有只读预览并确认执行；不提供强制覆盖。执行通过当前用户的直接 Call 和现有权限链，显示 Call 状态及 Executor 历史 COMMITTED/ABORTED/UNKNOWN，响应丢失时同一选择复用幂等键。跨 Workspace 不作为原子操作；预览不覆盖终端等外部副作用。文件内容差异及配套 RPC 尚属 C5b。

验证：Facet 全量测试 285 通过、12 跳过，typecheck、修改文件 ESLint、12/12 配套 HTTP 契约和构建后 BetterLeaks 通过；浏览器使用隔离的模拟授权和模拟回退结果核对选择、预览、确认和状态。Launcher 夹具用先前固定的 Core bafae3a、Facet 01bc900、Executor a87283e 本地包与真实 HTTP/gRPC 进程，验证多文件、外部修改后拒绝执行、无历史/缺记录、跨 Workspace 拒绝、回退自身和预览后撤权；Executor 同一源码版本的现有故障注入测试 6/6 覆盖第二文件失败及写入前撤权。真实组件结果不代表最新 Facet 界面已装包验收，也未覆盖远程 TLS 或真实 Provider。

C5b 前置修复：Executor d086cfdd47f1e491d191b785908df9c2a017e517、Facet aa2a393423e04f992adce1b8d0b083cf4bc07275、Launcher db0cc8d6aa4f1a567456c66ce1c7c3724fc0b46c。历史预览、回退和 PREPARED 重放在读取当前文件之前重新校验规范路径；文件被改为指向工作区外或工作区内其他目标的符号链接时，分别报告 outside_workspace 或 path_changed，force 不能绕过。该修复不宣称消除校验与文件访问之间的全部操作系统级竞态。

验证：Executor 历史及授权测试 32 通过、1 项按平台跳过，typecheck、修改文件 ESLint、构建及构建后 BetterLeaks 通过；Facet 冲突界面测试 12/12，Facet 和 Launcher 工作树扫描通过。真实组件夹具使用上述 Executor 源码构建的本地包（SHA-256 df83b615ba38d4e05677220a3a983a6f474aa47f3313196c9301294ee20709ff），搭配前述 Core bafae3a 和 Facet 01bc900 包，验证两类重定向被拒绝且目标内容不变。当时正文差异 RPC 和新 Facet 的真实打包验收尚未完成，后续结果如下。

C5b：Core 634bea8f8e714d2280a93cbb33b8008b6031f5e8、Executor 20c854eb7ea7aab07cf7ceac00a587e294b276a3、Facet 3cb7d2eee90aaa4861c61819e4c8197f16770394、Launcher 46c4e5d303d9400331378f1ebd6a91823f1bd45d。文件列表按需读取选中文件的当前值与回退目标，展示行级差异、Git blob 标识、文件不存在/空文件、二进制及截断状态；两侧 UTF-8 文本总量不超过 256 KiB。仅接受本次模拟实际包含的路径，沿用 file.read、工作区和控制文件边界；预览不持有锁，提交仍重新模拟。Core/Executor RPC 配套升级为 14，两份 proto 换行规范化后的 SHA-256 为 7ccc4211a5f1ebf1bb55b9bdb32b9fccad6ebb053008c7d60ddba93334a238e3；配套检查拒绝与 RPC 13 混用。

验证：Executor 历史与授权测试 34 通过、1 项按平台跳过；Facet 完整测试 292 通过、12 跳过，最终界面定向测试 19/19；Core OpenAPI 定向测试与 Facet/Core 真实 HTTP 合同 12/12 通过。各改动仓库的类型/定向规范检查、构建后 BetterLeaks 和 Launcher 工作树扫描通过。Windows 本地候选包 Core SHA-256 7b455cedc142ebeb7168c1666218a4733171da5a6a991805a8ba60194077d19a、Executor 3b507c84eb3bc5d93d35d1bca45041c21a6dc610887af80fca01a0363c716300、Facet 86fece9faa48ffa27765ab83eba7bc18e866a904125a8cd18f52e96c775e4cc2；真实 HTTP/gRPC 进程验证正文、空/缺失、二进制、截断、无关路径、撤权和既有回退。浏览器桌面与窄屏使用隔离模拟授权和合成数据验证显示，并非真实 Provider 验收。未覆盖远程 TLS、其他平台或发布。

C2：Core 8457e5b3937d547c6721e478f369f0c91ddc24ae、Facet 38ad0413d7cc5f7508903f5cb85e98c1c40282ab、Launcher 5d5fb7d504782662195718442c3aaefdd11d49d7。项目级 Skill 禁用状态随项目持久化，以项目 revision 防止并发覆盖；已禁用项从可用目录和 Agent 分配中移除，既有活动指令停用，历史记录保留。重新启用不自动加载或分配，已消失的 Skill 仍可在设置中重新启用。调用时再次检查禁用状态，覆盖已排队请求；权限、项目隔离与项目删除沿用现有边界。数据库格式升至 6，支持既有格式 3 至 5 升级及旧 EventLog 快照恢复；格式 6 数据库不能由旧版格式 5 Core 打开，回退前须保留可用备份，本次未验证回退。

验证：Core Skill、存储、PTC 和 Context 定向测试 139/139，新增旧快照与当前快照恢复、其他项目隔离测试通过；Facet 完整测试 298 通过、13 跳过，最终界面定向测试 10/10；配套真实 HTTP 合同 13/13、类型与修改文件规范检查通过。Core、Facet WebUI 和 host 构建后 BetterLeaks 退出 0；Launcher 工作树扫描通过。Windows 本地配套包执行真实 HTTP/gRPC 进程、重启、同包重装及权限撤销验证；从 Core 1af4dd2、Facet 82863d9、Executor a87283e 的配套旧包升级后，原项目数据、文件历史与 Artifact 可读取，数据库从格式 5 升至 6，Skill 设置生效。该升级结果只覆盖上述配套版本，夹具先初始化 Core 并显式启用共享文件系统；没有覆盖任意版本、远端 TLS 或真实 Provider。桌面和窄屏界面使用隔离模拟授权及合成数据验收。新版 Facet 针对旧 Core 显示功能不支持；新增第 13 项合同测试仍需在远程候选可获取后完成 CI 固定值汇合。

C3 实现待验收：Core 8ef416586d0cbb204d3f48efd476c8ce245cc683、Facet 9898df6bee774bb208b07e4bbf894fcc07f99c0a。实现项目级最大 Subagent 深度，默认 4，根深度为 0；在创建事务及压缩前检查，Fork 使用源节点的现有层级，降低上限不删除已有节点。项目更新沿用 revision 并发控制，旧 Core 不显示可保存的设置。数据库格式升至 7，旧格式迁移与 EventLog 恢复的实际行为尚待测试，旧版 Core 不能打开新格式数据库。

当前仅完成两仓 typecheck、差异检查及提交前 BetterLeaks 扫描；按用户要求，创建入口、并发、幂等重放、迁移、重启、Fork、界面和跨组件测试及构建留待集中执行。此状态不代表 C3 已验收或发布。

C6b 实现待验收：Core 8d1fe16d539d8ae8158403d4a667c5517cdf3d65、Facet d58f37dfc3ade06d20d113cad25fb2822a294674。普通模型及压缩尝试记录编译请求包含的提示来源类别、配置层、摘要、请求位置和角色，界面按尝试显示，不额外复制提示正文；已有记录没有该字段时显示未记录。该记录表示包含在已编译请求，不能单独证明 Provider 已收到请求。

当前仅完成两仓 typecheck、差异检查和提交前 BetterLeaks；按用户要求，重试、模型回退、不同适配器、覆盖项、Skill、压缩及流式界面的行为验证和构建留待集中执行。此状态不代表 C6b 已验收或发布。

F5 首个子项实现待验收：Core 5d5f103c2229643052f2cce2a53ff9037a462e08、Facet 1bbac870dad19c26cc031db5319dbb1bf477ecb6。按 Skill 来源隔离无效元数据或读取失败，保留该来源上次有效快照；同名时报告选中及被覆盖来源，工作区整体不可访问时显示沿用旧目录。来源使用工作区路径序号和相对路径，错误不回显 Skill 正文。

F5 第二子项实现待验收：Core 63e7c5bce09d4f9b5b35a4c2ffb97eacb96510a6、Facet 3d2109dc7ef7160b49db3978152c0c314fd17526。可在 Core 配置中使用 skills.extraRoots 和 skills.exclude 指定工作区相对目录或排除路径，默认搜索根优先；刷新时应用当前配置并检查实际解析路径仍在工作区内。项目 Skill 设置显示仍使用旧指令快照的 Agent 数量，刷新不会自动替换已加载指令。

Core 2d294a34b378f6821431ac6c634f2922a9149807 为既有 Skill 辅助文件样本增加 file_list_truncated，保留最多 10 项的样本；该样本本身不视为分页接口。

Core 1ebaf70 在 Skill 工具说明中明确该列表只是样本，并指向现有的 list_workspaces 和 read_file 目录分页；后者继续执行 Workspace 和 file.read 授权。它只提供逐目录浏览，不提供单一递归清单或新界面。typecheck、修改文件 ESLint 和提交前 BetterLeaks 通过；完整资源浏览和授权行为待集中验证。

当前仅完成两仓 typecheck、差异检查和提交前 BetterLeaks；坏条目、冲突、禁用、源变更、路径排除、符号链接、工作区离线、样本截断及界面行为待集中验证。附件递归清单、非共享远端发现和分层项目规则尚未实现；不能将 F5 整项记为完成。

F6 首个子项实现待验收：Core 4317d20b61ac69b6285d0846a5436e5c6e2c81e6、Facet 4e9cbb22f7da64628df5baa170a1ab639ba67085。配置页面显示 MCP 启动发现成功、失败及发现工具数量，不能据此断言当前连接仍可用；Agent 界面区分分配、发现、加载和当前尝试快照。回读时发现此前 C1 所指的两个现有 Agent 控制入口使用分页和批量字段，而当前 Core 实际返回数组并接收单个 capability_id；本次已按现行合同调整，之前的 C1 验证不能证明这些入口能联通真实 Core。

F6 stdio 实现待验收：Core ee9117772f8f09f7ec1c45e7e142a8c74a39ab4d/69b5915596ea04f77147de2403e44d37bb65bfe0、Facet 1d4be0ea5e5a96ea123060b84ec61e9140d9703d/a280897079602f083be274204f726e6345b089ca。使用固定版本的官方 MCP 客户端，在 Core 主机以参数数组启动受配置管理的命令；支持环境配置、超时、输出缓冲限制和 Core 关闭清理。旧 HTTP 配置仍采用原路径；修复 HTTP 设置页保存时可能把已有令牌替换为占位符的问题，并更正配置接口返回内容的表述。stdio 协议模式支持 auto、legacy 和 2026-07-28；auto 会启动一个短暂探测进程，固定模式避免该探测。

F6 目录刷新实现待验收：Core dfc8fb8271b3f58e1c5f6ca1c8d2e535a3d86458、Facet ee18fd881e3c454c8f7bd0b0db299aef7152f026。stdio 工具变更通知及强信任客户端的手动刷新重新发现目录，候选通过注册验证后同步替换项目目录；失败保留上一份目录，在途调用继续持有原连接，后续派发重新检查冻结的尝试及当前目录。已退出的 stdio 进程可通过手动刷新重连。

当前仅完成两仓 typecheck、差异检查与提交前 BetterLeaks；真实 Core/Facet 能力控制、stdio 握手、环境变量、超时、退出清理、不同协议版本、交互请求、目录变更并发、冻结尝试、权限及界面行为待集中验证。不能将 F6 整项记为已验收。

F6 授权修复：Core 011481d。回读静态检查发现目录刷新接口没有等待异步强信任复核，授权变更时可能提前执行刷新；现已等待复核。单项 HTTP 测试覆盖复核拒绝不刷新及通过后刷新，相关源码 lint 和提交前 BetterLeaks 通过；其余 F6 集成验收仍未完成。

A4 本地门禁：Core 236f734、Facet 38ca6b1、Launcher 13c2050。在现有 ESLint 入口检查 TypeScript 运行时导入环与未解析导入，Launcher 新增同类入口并接入 native CI；Facet 将 workspace 别名视为内部依赖。校准夹具确认 NodeNext .js 到 .ts、Launcher .ts 导入、纯类型环、缺失导入和 Facet 别名环的预期结果。三仓完整 lint 与当前工作树 BetterLeaks 均退出 0；Rust 现有 crate 依赖方向已检查，远程 CI 尚未运行。该检查不将跨进程动态关系当作静态导入关系。

D1 实现待验收：Core 7050091。Artifact 列表、元数据和字节读取路由及专用 Range 解析迁入独立模块；继续经原注册器执行权限检查和 OpenAPI 装配，存储及响应语义按原代码保留。当前完成 typecheck、修改文件 ESLint、差异检查及提交前 BetterLeaks；授权、跨项目、分页、全部 Range 边界、响应头和 OpenAPI 回归留待集中执行。

D4 实现待验收：Core 78f1290。ResultDocument 的字段投影迁入不持有 Store 的纯函数，Store 仍调用一次 getResult 执行现有读取与项目校验；事务和上下文写入未迁移。当前完成 typecheck、修改文件 ESLint、差异检查及提交前 BetterLeaks；Result 各内容类型、旧数据、项目隔离与读取副作用待集中验证。

D5 实现待验收：Core 61b7593。Agent 请求的工具定义、推理档位、输出预算和 Provider 可见选项交给纯函数构造；模型解析、请求编译、缓存、重试和授权仍在原位置。当前完成 typecheck、修改文件 ESLint、差异检查及提交前 BetterLeaks；同模型重试、新输入失效、压缩、取消和撤权行为待集中验证。

E1a 实现待验收：Core 08493e5、Facet 89cc291。数据库格式升至 8；historyRetention.idempotencyResponseDays 可配置完整响应保留天数，未配置时为 30 天。每小时最多裁剪 256 条数据库响应正文，保留主体、键、请求摘要、操作、作用域及可用结果引用；同请求返回不可自动重试的 410 IDEMPOTENCY_EXPIRED，内容冲突仍为 409。旧记录可能只有作用域引用。状态页显示有效天数、累计裁剪数量和最近失败；旧版 Core 不能打开格式 8 数据库，回退须保留可用备份。

版本 7 升级、原响应重放、裁剪后防重与冲突的单项隔离测试通过，两仓 typecheck、修改文件 ESLint、差异检查和提交前 BetterLeaks 通过。并发、进程重启、撤权恢复、对象删除、事件日志重建及界面行为仍待集中验收。裁剪不删除去重标记，也不清除既有事件日志快照中的旧响应，不能宣称整体存储有界或旧日志已清除。

E2 实现待验收：Core db79302、Facet 89da021。数据库格式升至 9；默认保留最近 30 天或每个 Agent 最近 100 条 Attempt，并保护各模型最新 Agent 基线、最新诊断以及活跃 Run/Call 引用。每小时有界裁剪终态 Attempt 的请求正文，记录裁剪状态及时间，保留其他审计字段；保留天数和每 Agent 最低条数可在 historyRetention 配置。界面在 Attempt 列表、详情及存储状态显示裁剪情况。旧版 Core 不能打开格式 9 数据库，回退须保留可用备份。

版本 7 迁移、防重及请求基线/活跃 Call 的两项隔离测试通过，两仓 typecheck、修改文件 ESLint、差异检查和提交前 BetterLeaks 通过。冷数据、并发新 Attempt、重启、事件日志重建、任务删除与界面行为待集中验证。裁剪本身不解压请求正文；事件日志开启时仍沿用现有完整快照的异步物化机制，旧日志快照不会因此缩小。

D2 实现待验收：Facet 31e934c。项目、Workspace 和任务导航协调迁入独立 Hook；切换先变更 client scope，再取消旧查询，重连不等待取消。旧作用域若已重新激活，取消完成时不会移除该作用域缓存；Workspace 偏好更新读取最新本地值，已删除项目的旧作用域也进入清理流程。当前完成 typecheck、修改文件 ESLint、差异检查及提交前 BetterLeaks；快速切换、取消失败、旧响应、项目删除和重连行为待集中验证。

D3 实现待验收：Facet 841c257/d205e9c。ChatView 的查询、分页及当前视图流缓冲分别迁入独立 Hook，消息窗口、草稿和读屏提示仍由视图管理。释放缓冲前先确认 Step 输出；正式消息路径还要求 Context 和消息查询成功且消息不是占位数据，失败 Attempt 仍可按现有语义释放。后台 Agent 的回收仍由同步控制器负责。当前完成 typecheck、修改文件 ESLint、差异检查及提交前 BetterLeaks；流与查询到达顺序、查询失败、切换/卸载、分页锚点和读屏行为待集中验证。

B3b 实现待验收：Launcher 3dc379d。原生设置页按组件查询安装所用 scoped registry 及 npm 报告的来源，并可打开来源配置文件；只将脱敏地址、来源和文件路径传回界面，不记录配置正文。查询复用安装的 cwd、隔离 prefix 和项目配置，目录不存在时不为查询创建组件目录；临时目录无法清理时在界面报告路径。

当前完成 Launcher TypeScript typecheck、Rust cargo check、格式及差异检查，并在沙箱内 Git 子进程 EPERM 后于授权环境运行 BetterLeaks，退出 0。用户级与组件级优先级、环境覆盖、相对配置、路径含空格、脱敏、异常清理、文件打开及原生界面行为待集中验证；尚未构建或发布该版本。

F10 提示词首个子项实现待验收：Core e7cd1df、Facet c73ae22。用户可以在受现有强信任写入保护的配置中编辑附加系统指令和摘要指令；每次保存递增对应版本，恢复默认保留版本号，配置文件摘要用于并发检查。系统指令加入正常请求与独立压缩请求，摘要指令追加于原有压缩指令；来源摘要随编译请求记录。新建 Session 的界面可填写独立初始化指令，草稿保留至创建成功；新创建的根和子 Agent 为该类 Context 项标记来源，旧项仍按普通 Context 指令显示。创建时指令尚无可复用的版本管理，声明式插件未实现。

当前完成两仓 typecheck、修改文件 ESLint、差异检查和提交前 BetterLeaks；配置并发冲突、不同 Provider 编译及缓存指纹、压缩前缀、初始化指令来源、界面和实际请求行为仍待集中验证。未执行构建或发布，不能将 F10 整项记为完成。

F11 国际化首个子项实现待验收：Facet f72bdba。语言偏好接入词典，主导航、控制中心导航、连接状态、通用设置和新建任务输入区支持英文及简体中文，语言变化同步更新页面语言并沿用本地偏好持久化。语言选项标记中文仍为部分界面；其他页面、错误码及其详情尚未完成翻译。

当前完成 typecheck、修改文件 ESLint、差异检查及提交前 BetterLeaks；切换/刷新、无障碍标签、布局、旧偏好和各视口行为待集中验证。未执行构建或发布，不能将 F11 整项记为完成。

F11 背景子项实现待验收：Facet 9503816。支持选择本地 PNG，限制输入文件 8 MiB、单边 4096 像素及总计 800 万像素，解码后保存静态 PNG 至浏览器 IndexedDB；用户可调整不透明度或移除图片，保存失败保留原图。图片仅作为主内容区背景，不上传至 Core。其他格式、内嵌承载及 TUI 未实现。

当前完成 typecheck、修改文件 ESLint、差异检查和提交前 BetterLeaks；解码、浏览器存储失败、刷新、背景缺失、主题/窄屏、可读性和 reduced-motion 待集中验证。尚未构建或发布。

F1 压缩协调基础实现待验收：Core 6430b1d。回读确认现有压缩路径没有共用互斥；现按 Agent 阻止并发压缩，并在新输入到来时取消可抢占的压缩，等待其退出后开始新运行。客户端撤权与运行时关闭会取消对应压缩；有压缩任务的项目运行时不会被空闲回收。

当前完成 typecheck、修改文件 ESLint、差异检查和提交前 BetterLeaks；压缩互斥、新输入、取消、撤权、关闭及 Provider 不响应取消的行为待集中验证。后续空闲压缩实现如下。

F1 空闲调度实现待验收：Core 97f9b66/d10cba4/52e3055、Facet 657e19a。数据库格式升至 10，记录每个 Agent 的显式授权、设置版本、已尝试 Context 版本及状态；旧版 Core 不能打开格式 10 数据库，回退前须保留可用备份。后台能力默认关闭，需同时开启全局设置及 Agent 授权；默认空闲 10 分钟、达到模型窗口的 70% 后才候选。调度串行，每次最多一个模型尝试，同一 Context 版本不自动重复尝试；新输入、关闭、撤权及退出会发出取消。发送前等待已启用的事件日志写入，再检查权限、Agent 状态和版本；事件日志是否执行磁盘同步仍由现有 fsync 配置决定。界面显示最近一次尝试的用量，不代表累计费用。

仅完成隔离空库从版本 9 升至 10 的一次迁移冒烟，以及两仓 typecheck、修改文件 ESLint、差异检查和提交前 BetterLeaks；未调用真实 Provider。旧库含数据迁移、旧事件日志重建、授权撤销、单次收费、并发输入、慢或忽略取消的 Provider、启动恢复、界面和各平台仍待集中验证。未构建、未发布，不能将 F1 记为已验收。

F7 Shell 首版实现待验收：Core 1180787、Executor a3079a6、Facet 1313fcd。Executor 在自身 PATH 的绝对目录中发现 PowerShell、Windows PowerShell、Bash 或 sh，目录有数量上限并报告截断；通过工作区及 process.execute 授权返回预设。用户显式选择后，Executor 在派发时重新发现程序，以固定参数将脚本作为一个参数交给选定 Shell，沿用现有工作区、权限、超时和输出限制；直接执行命令及参数的原模式仍保留。Facet 显示实际程序并提供刷新，不自动选择 Shell。Core/Executor RPC 升至 15，两份 proto 规范化换行后的 SHA-256 为 bd96f0205de04b85d5337652032523dd120c4a056109d5e49df89b6fe31aa198；需使用配套组件，不能与 RPC 14 混用。

当时完成三仓 typecheck、修改文件 ESLint、差异检查及提交前 BetterLeaks。尚未验证真实 RPC、撤权、输出/超时/取消、带空格及 Unicode 的脚本、Windows Shell 或其他平台；PATH 之外的安装不会被发现，Git Bash/MSYS2 专属路径转换、交互终端与 Bun 未实现。工作区限制不构成操作系统进程沙箱；未构建或发布，不能将 F7 整项记为已验收。

F7 Git 忽略首版实现待验收：Core 875ce47、Executor 2148600。Workspace 根目录自身包含 .git 标记时，glob/grep 的递归遍历默认应用该根以内逐层 .gitignore；include_ignored 可绕过，隐藏项仍由 include_hidden 控制，显式文件不应用忽略规则。响应报告已遍历根的适用状态和显式目录是否被排除。读取规则前检查相应目录及读取权限，规则文件超过 1 MiB 或无权读取时明确失败；使用已固定版本的 ignore 库，不调用 Git。Core/Executor RPC 升至 16，两份 proto 规范化换行后的 SHA-256 为 ef24710f0948c5992d14a605b4ba9dcd0f30735c9c80b8e58f9684090cb55a68，需使用配套组件。

本实现大小写敏感，不读取 Git index、.git/info/exclude、全局排除或 Git 大小写配置；根目录位于更大仓库内部而自身没有 .git 标记时显示不适用。已跟踪文件也按 .gitignore 过滤；规则不是权限控制。仅完成离线锁文件安装、两仓 typecheck、修改文件 ESLint、差异检查及提交前 BetterLeaks，嵌套规则、否定项、授权、链接、不同平台、真实 RPC 与既有搜索回归均待集中验证；未构建或发布。

F7 合同修复：搜索结果新增的 gitignore 状态已加入 Core 的封闭输出 Schema，避免 Registry 拒绝正常 glob/grep 响应。单项定向回归确认两种响应可通过 Registry，未知状态会被拒绝；不代表 Executor 搜索或 RPC 集成已验收。

F8 侧问首版实现待验收：Core 367d46f、Facet da2f72f。创建侧问时在独立 Session/Agent/Run 复制来源工作上下文截至最近完整工具边界的内容及适用覆盖，记录来源 Context 版本；来源可以继续运行。侧问继承发起者与来源活动 Run 的权限交集，不分配工具，请求禁用工具和原生搜索，服务端拒绝侧问创建 Call。侧问结果默认只保存在独立 Session，用户可取消，或显式将完成的问答作为新消息加入来源；创建和引用均使用幂等键。界面支持 /btw 并显示最近 50 个侧问，更多记录当前不分页显示。

数据库格式升至 11，旧版 Core 无法打开该格式，回退前须保留可用备份；旧事件日志快照恢复代码已更新但未实际验证。内存数据库冒烟覆盖主 Run 保持运行、稳定输入复制、侧问 Call 拒绝、成功结果、重复创建/引用及外键检查；两仓 typecheck、修改文件 ESLint、差异检查和提交前 BetterLeaks 通过。实际模型请求及意外工具响应、未完成工具批次、授权撤销、成本、旧库迁移、事件日志重建、多视口和界面交互尚待集中验证；未构建或发布。

## 尚未验收的边界

- Core 工作流默认 Facet 82863d97 仍为可远程检出的旧支持基线，其合同没有新增阈值断言；新 Facet 提交可获取后，须用显式完整 SHA 验证候选，再推进支持固定值。不能把当前默认 Core CI 声称为新增 12 项覆盖。
- 本地工作流静态验证和合同运行不等于远程 CI 成功；没有推送、触发发布或更改账户配额。Executor CI 已启用，但没有把 enabled 当作通过。
- 真实 Provider、Bun、POSIX、远端 TLS、任意历史版本升级和公开发布包尚未验证。
- Windows ZIP 从隔离目录解压并使用隔离配置/临时目录验证；部分测试在限定范围提升执行以读取自建临时目录，没有修改 ACL，也没有覆盖所有安装目录的完整性标签组合。
