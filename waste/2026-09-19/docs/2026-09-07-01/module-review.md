# 模块设计审查

严重程度是当前可达影响，不是修复工时。未发现经验证的 Critical 级漏洞；以下 High 不等于所有默认任务必现。实验名称均可在 [experiments](experiments/README.md) 找到原始结果。

## H01 · High · Context 变换破坏工具协议

**Observed**：`src/runtime/context.ts:110` 的 microcompact 保留最后 4 个 message；`:119` 的 collapse 逐个删除第 2 个 message。它们不检查 toolCallId 配对，不按 TurnGroup 操作。`Store.compactContext`（`src/store/store.ts:1343`）也直接按 ordinal 锁定；`agent.ts::preservedOrdinal` 逐 item 而非 group 选择。

复现：5 个工具结果的合法回合，经两种投影后留下没有 assistant tool-call 的 tool result；Store Compaction 以 result ordinal 为边界也出现相同问题。**Inferred**：Provider 拒绝输入或模型失去调用语义。**Recommendation**：先构造协议单元，再按完整单元裁剪、保留和 fork；统一在模型输入边界验证配对。不要仅对错误请求重试。

## H02 · High · 工具失败没有完整回注给模型

**Observed**：`src/store/store.ts:1488 :: yieldResults` 的模型可见 content 只有 `{content, artifacts, truncated}`，漏掉 Result 的 `outcome/error_code/error_message`。`calls.ts::#execute` 捕获异常时经常写入 `{}`，所以模型收到 `{content:{},artifacts:[],truncated:false}`。`result-error-loss` 实测数据库保留 ENOENT，但下一轮输入没有它。

**Inferred**：工具无法提供有效自纠错信号，空输出可能被当作成功且无内容。Executor command 输出含 exit_code 时仍可被模型识别，不能说所有工具失败都不可见。**Recommendation**：定义一个稳定 model-visible Result envelope，将 error、uncertainty、truncation、artifact retrieval 一起回注；同步修正 diagnostics 的 Failure 识别。

## H03 · High · 结束原因与 reasoning 连续性丢失

**Observed**：`model.ts:120` 发出 `end.reason`，`agent.ts:366` 起的事件分支没有消费 `end`；自然结束迭代便 Attempt success，无工具便 Run success。`finish-length/content-filter/tool-calls` 的受控流均得到 success。thinking 只通过 SSE 发出，不保存；`contracts/model.ts::ModelMessage` 没有 reasoning metadata、signature 或多模态 part。

**Inferred**：输出截断、过滤或不完整工具轮会过早终结；需要保留 reasoning state 的模型无法按原生协议续接。不能据此断言所有模型必须回传明文思维。**Recommendation**：按 Provider 协议保留 opaque reasoning item，区别 stop/length/refusal/incomplete/error；合法续接与失败显式表达，避免盲目“继续”。

## H04 · High · Policy 拒绝可留下半批 Call

**Observed**：`agent.ts::#materializeCalls` 的 Assignment/参数检查有局部失败 Result 路径，但 `decidePolicy` 在该 catch 外。前一个 Call 已保存 QUEUED、后一个被拒绝时，函数整体抛错，`#executePartitions` 没执行；`finishStep` 不收尾这些 Call。`policy-denial-orphan-queued-call` 复现 Run failed/POLICY_DENIED，第一 Call 仍 QUEUED。

**Inferred**：活动对象无法正常清空、归档被阻、账本与 Run 不一致。**Recommendation**：把每个完成 tool block 的 Policy rejection 变成有序失败 Result；批处理整体失败必须终结尚未执行的 Call。拒绝不能悄悄丢 ordinal 或清除已发生的副作用。

## H05 · High · Compaction 丢失输入、fork 名称承诺过强

**Observed**：`agent.ts:687 :: #summarize` 使用投影后的 `.messages.map(role/content)`；`toolCalls` 的 arguments 不在该文本中；摘要请求只取前 `preservedSegmentBytes` 字节。该字段同时控制保留尾部与摘要输入长度，却不做目标 compactor token preflight。compact fork（`store.ts:512` 附近）只保存摘要。full fork（`store.ts::createSubagent`）只复制 COMPLETE group，当前 OPEN group 中的最新用户目标被排除；`full-fork-excludes-current-open-turn` 已复现。

**Inferred**：长任务的关键工具参数、最新任务目标和本应保留的近端事实可能缺失；“full” 不等于当前模型看到的完整输入。**Recommendation**：Summary 从明确的 Full Context prefix 生成，tool protocol 转为带 ID 的可理解文本；preserve 以完整单元复制；fork 为当前目标提供显式可见输入，并说明边界。

## H06 · High（长任务/启用日志时）· 同步全量工作放大延迟与存储

**Observed**：`context.ts::prepareSource` collapse 每删一项重新序列化和 token 扫描，近 O(n²×单项字节)。实测 100/1,000×1KiB 为约 94ms/9.33s；profiling 指向 estimateTokens、正则、prepareSource，并阻塞 timer 2.8s（500 项）。`store.ts:1607 :: #write` 开启 EventLog 后每次 `exportState()`；`event-log.ts::append` Promise 队列保存整库对象，150×2KiB 输入生成 83,825,625 字节日志。

**Recommendation**：一次扫描计算可裁剪单元和估算累计量，最终重新估算；EventLog 改增量命令/变更加周期 checkpoint，并限制队列和轮转。默认日志关闭是重要反例；不要把这个成本归到每个默认运行。

## H07 · High · 取消与正常异常没有统一副作用账本

**Observed**：启动 `store.ts::recover` 会生成 ledger；`cancelAgent` 和 `finishStep` 没有调用相同逻辑。`AgentRuntime.cancel` 先逐 Call 取消，再终结 Agent；`cancel-without-side-effect-ledger` 证明取消后、随后 Recovery 后 ledger 均为 0。Call 的 Result 可以已保存，不代表它已进入下一轮 Context。普通流失败时已输出的 text/thinking 也没有完整持久化。

**Inferred**：用户重开任务时模型可能遗漏已做操作或不确定结果。**Recommendation**：建立共享的“非正常 Step 终结”事务路径，保留已确认输出与 uncertainty；不要自动重做有副作用工具。

## H08 · High（长结果任务）· Artifact 脱离模型可取回路径

**Observed**：`results.ts::normalizeOutput` 在 64KiB 以上且未超总限时把 content 置 null，正文存 gzip Artifact；`large-output-artifact-only` 已复现。`artifacts.ts::read` 可供 HTTP 使用，但 kernel/executor 工具目录没有按 artifact_id 分段读取的工具；ModelMessage 也不能携带图片/audio bytes。外部 MCP 二进制同样转 Artifact。

**Inferred**：UI 能下载不等于模型能理解；大日志、长文件、图像返回可使任务证据丢失。full_access shell 可能绕路读文件，但不是可靠的 Artifact API。**Recommendation**：返回可读 preview、总大小、类型和 retrieval handle，提供预算化 read_artifact；二进制按 Provider 多模态能力转换。

## M01 · Medium · Provider 调度缺少资源预算

`AgentRuntime.wake` 每 Agent 一个 Promise，但没有全实例 Agent/model request admission；Scheduler 只限制 Call，PTC 根 hosted program 也不是普通 Scheduler lease。`#sample` 首内容前重试无错误分类/backoff；Agent/Compactor 请求无统一 deadline。**Inferred**：并发 Agent、重试和摘要可放大 TPM/RPM 与成本，慢流拖住关闭。建议 per-provider semaphore、429/backoff、Run spend/time/step budget，保留用户 override。

## M02 · Medium · 轮询、监听器与 LSP 生命周期

`calls.ts:42 :: waitAll` 每 25ms 扫描所有 Call/Result；`scheduler.ts::acquire` 注册的成功调用 abort listener 不在 release 时移除，20 次完成后仍有 20 个，已复现。`LspPool.#clients` 按用户 session_id 缓存，无 session 上限/TTL；初始化失败时 created Promise 已 reject，后续 then 无法 close 已创建进程。`lsp-process.ts` 只消费 stdout，stderr 无 drain。后两项为代码证明的资源管理缺口，未声称做过长期 LSP 泄漏实测。

建议事件驱动 wait、listener dispose；LSP 在拥有 process 的 try/finally 内清理失败启动，设置总量/idle 限制并 drain stderr。`subagent_wait` 占普通 Call slot，低并发限额下 Parent wait 可让 Child tool 无 slot，属于待交错复现的饥饿风险。

## M03 · Medium · SSE / MCP 限额不覆盖实际传输缓冲

EventBus 自身队列有 event/byte 上限，是已实现保护；但 `http/server.ts:601 :: send` 忽略 `reply.raw.write()` 返回值，继续 drain 应用队列。**Inferred**：慢客户端可把积压转移到 Node socket buffer。未做慢客户端压力实测。`mcp.ts::boundedText` 先 `arrayBuffer()` 全量读取再判长度；SSE 也是完整读完后解析，长连接不结束就要等 timeout。建议增量 reader、字节计数、匹配 response 后停止读取、HTTP drain 背压。

## M04 · Medium · 可配置但未接通的语义

见 [implemented-but-ineffective.md](implemented-but-ineffective.md)。重点是 Profile reasoning/structured output、Cache wire hints、能力目录 token budget、Executive gate、agent-ops instrumentation。不要把固定 `contextStrategy=default`（有语义校验）误报成任意策略 silently ignored。

## M05 · Medium · 控制面的不一致

`kernel-capabilities.ts::execute` 统一 unwrap arguments，使 `slash_command_run` 带 nested arguments 时先丢 command；复现得到失败 Result。`#broadcast` 和 HTTP broadcast 都只发 children，不支持文档里的 child → parent/siblings。`update_plan/update_todo` 共用同一 agent_plans 表，ContextEngine 不读该表，只有工具历史可间接携带计划。

`Store.#copyContextRange` 不复制 overrides，并从最新 compaction.ordinal 起复制，可能遗漏逻辑上保留但 ordinal 在 compaction 前的 unlocked tail。前者由函数完整扫描确认，后者是调用与排序推断，尚未专门复现。

## M06 · Medium · 可观测性与运维完成度

`Observability.record` 的调用点仅 HTTP 和 host lifecycle；agent/call 没接入，agent-ops 正常为空。EventLog 单次写失败导致 Promise 链持续 rejected，后续记录停止；`load()` 全量读历史。Snapshot 在全量 materialize 后才检查 maxEntities；全局 state_revision 用作分页冲突判断意味着其他 Project 写入也可令页 cursor 失效。`cleanup.ts::applyPurge` 在 SQL 已删后清理 Executor 历史，失败缺持久重试清单。

## L01 · Low · 类型与职责集中

Store 以宽 `Document` 返回实体；业务侧重复 string/number 检查，编译器对领域合同帮助有限。Kernel 直接依赖具体实现，测试需要结构替身。建议先建立关键实体返回类型、抽取纯 Context 协议单元；不建议仅为“架构漂亮”拆大量一方法接口。

## 反例与未采纳的判断

- 并行 API 并非全部串行：Scheduler 12 个独立工作在 limit 1/4 下实测最大并发 1/4，约 296/74ms。
- Skill、MCP、PTC 不应一律列成缺失：Skill 会注入 system，MCP 有分页和 elicitation，PTC 有 SDK bridge；各自完整度不同。
- generic system prompt 很短，没有证据表明默认 prompt 过长或内部指令大量冲突。
- 未证明当前 slash wrapper 能绕过目标 Policy；实验反而先遇到参数故障。
- Pair 是有意设计的设备白名单；不能当作强认证，但本报告不以单用户产品缺少企业 SSO 为主要缺陷。
