# 开发方案复审裁定

日期：2026-10-31。状态：方案修订记录，尚未实施软件变更。依据两份独立评论，并核对涉及争议的当前源码与文档规则；不把评论者的静态检索当作运行验收。

主文档：[开发执行方案](./development-plan.md)；跟踪入口：[工单清单](./task-checklist.md)。原始会话标识与本机定位保留在未跟踪的本地评审记录。

| 编号 | 评论与判断 | 处理结果 | 落点 |
| --- | --- | --- | --- |
| R01 | OpenCode 提醒 GUI 已在单独线程；DeepSeek 确认同步 control::run 阻塞后台 current_thread runtime | 收紧表述：GUI 未被该调用直接阻塞，但后台 runtime 仍被同步管道读取/等待阻塞，不能只分队列。审批准确位置为 Manager.#status，由 report 调用 | B1 |
| R02 | 两边都要求评估常驻 Node 审批路线 | 采纳。三路线对比写入 B1a；首轮默认常驻 Node，复用已测文件协议；不采用每轮 spawn，不保留静默自动降级 | B1、G0 |
| R03 | DeepSeek 指出 B1 和 G4 可能二次转移审批所有权 | 采纳。B1 定义 PairingService/管理实例生命周期，G0 仅替换引擎，G4 只增加 CLI/serve 宿主 | B1、G0、G4 |
| R04 | DeepSeek 要求移出阻塞调用后增加明确并发机制 | 采纳目标，采用最小机制：单一管理消费者 await blocking JoinHandle，不 detach；无需在已有串行边界上叠加 Mutex。增加两管理动作并发提交和审批继续前进的验收 | B1c、A0 |
| R05 | OpenCode 指出 Actions 配额是外部依赖 | 采纳。A2-code 与 A2-ext 分开，明确维护者权限职责；只在发布门禁汇合，不阻塞独立源码开发 | A2、执行清单 |
| R06 | DeepSeek 要求为可重复夹具安排工作 | 采纳有限版本。新增 A0，复用真实组件和已有 helper；假 Provider 可用于模型，假组件只测管理故障；按具体用例增量注入，不建设通用测试平台 | A0、B6 |
| R07 | DeepSeek 建议复用迁移逻辑并合并 C2/C3、E1/E2 版本 | 部分采纳。集中迁移入口及旧版本 fixture；不为少几个版本强行合并独立功能，也不重写已经被运行的中间格式。允许确无中间交付的共同批次合并 | 第 7 节 |
| R08 | OpenCode 建议用每仓会话标记协调，另要求热点串行 | 采纳协调目标。独立 worktree、任务领用、分支/HEAD/dirty核对与文件归属；普通时间标记不能当锁，不存个人路径/会话标识到跟踪文件。写明 Core/Facet 热点串行顺序 | A1、第 10 节 |
| R09 | DeepSeek 要提高 C5/C6 的用户价值优先级 | 采纳排序方向。原稿并非把 C5 放在全部 D 之后；修订进一步固定 M2/M3，先交付现有回退入口，再补差异 RPC，结构提取按实际依赖穿插 | 第 1/10 节、C5/C6 |
| R10 | DeepSeek 建议 C1 并入 C6 | 同发布批次、独立实现与提交。设置假开关和消息解释并非同一责任，不等 C6b 的新来源合同才修 C1 | C1、C6 |
| R11 | DeepSeek 建议 B3/B5 可后置 | 部分采纳。已有 npm 安装反馈支持保留 B3a；完整 UI B3b 可后置。B5a 本地状态/恢复保留，B5b 远端/证书可独立，但未完成时不得宣称远端或旧版全功能等价 | B3/B5/B6 |
| R12 | DeepSeek 建议方案落在仓库并维护 checklist | 采纳。依照 Core 文档生命周期规则放入日期批次，建立唯一方案、工单清单及复审记录；旧本地入口只指向当前版本 | 本目录、document-lifecycle |
| R13 | DeepSeek 提醒 init 的 bin/help/Launcher 调用约定 | 采纳细化。保留现有 bin 映射，增加共用命令解析/help/错误；Launcher 首轮仍调用既有 bootstrap，不默认添加未知 CLI 参数 | B2 |
| R14 | OpenCode 要求规划自身随执行更新 | 采纳。44 个任务逐项记录状态、负责人、验证及配套提交；子项/外部阻塞分开，下一工单明确 | task-checklist |

## 本次核对的关键依据

- Launcher backend.rs 现有 OS 后台线程承载 current_thread runtime；control.rs 以同步管道读取并等待子进程。主 UI 线程和后台 runtime 不能混称。
- Manager.report 调用 #status；approvePending 位于 #status。install.ts 的 withComponentLock 使用进程内 Set，不能被当作独立短进程之间的锁。
- Core 的数据库入口先执行格式断言后执行 schema，支持本次迁移顺序修订；集中实现应沿现有入口扩展。
- Core 的 bin 已指向统一 Node 入口，init 属于命令解析变更，不当然要求修改 bin 映射。
- Core 文档治理规定专题文档放入 docs/YYYY-MM-DD-NN 并标明状态，支持仓内落地；并行会话的具体机器定位不属于可提交文档内容。

本次仅校验文档、链接、差异与事实边界；没有因复审而执行模型调用、安装组件、修改配额或运行软件构建/测试。
