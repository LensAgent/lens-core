# Lens Core 代码质量审查与修复建议

> 状态：已完成源码审查及部分隔离复现；修复建议尚未实施，能力扩展不代表已批准需求。
>
> 日期：2026-09-21
>
> 仓库：`LensAgent/lens-core`
>
> 审查分支：`codex/optimize-context-management`
>
> 源码基线：`e7325fd77d51512ac68a59ee56186c5516d1b32c`
>
> 范围：模型能力释放、上下文管理控制、工具 schema、MCP/LSP 接入、HTTP 路由契约和相关测试门禁。

## 1. 结论与证据边界

上下文执行与恢复机制已有较好的工程基础，但 Provider 语义保真、外部工具契约及 HTTP 契约仍存在跨层断点。共同成因是内部对象、协议数据、持久化状态和界面展示共用或简化了数据结构，而测试主要覆盖已有主路径，尚未充分覆盖这些边界。

本报告记录的是上述基线的实现状态，不是新实现规范。源码、机器可读 schema 和实际运行结果优先；`waste/` 不作为当前实现依据。本文引用的源码行号以基线为准。

| 维度 | 当前评价 |
| --- | --- |
| 模型能力 | 工具调用、图片、PTC、缓存路径已有实现与测试；推理状态往返及 Provider 参数映射不足 |
| 上下文 | Full/Working 分离、压缩来源追溯、工具交换边界、重试前接纳新消息较扎实；reset、preview 语义存在缺陷 |
| 工具 schema | 有输入验证基础；输出契约未贯穿全链路，部分复杂输入过于宽泛 |
| MCP/LSP | 已有真实适配代码；命名、参数透传、取消和初始化失败清理仍影响可用性 |
| HTTP | 版本化、修订检查、幂等已有机制；OpenAPI 尚不能可靠支撑客户端生成与契约验证 |

本次审查运行以下已有测试，结果为 **123 项通过、0 项失败**：

```powershell
node --import tsx --test scripts/test-context.mjs scripts/test-context-boundaries.mjs scripts/test-ptc.mjs scripts/test-results.mjs scripts/test-cache.mjs
```

另外执行了本地 HTTP 捕获、模拟传输、临时 SQLite 和模拟子进程探针。探针没有提交为回归脚本，临时资源已清理；下文记录观察结果与复现条件，不将其表述为仓库已有测试覆盖。没有调用真实付费模型或生产 MCP/LSP 服务，没有以本轮结果证明真实模型质量、生产服务兼容性或完整部署可用性。文档整理阶段未重复运行这些测试。

## 2. 问题清单

| 编号 | 优先级／类型 | 问题 | 证据状态 |
| --- | --- | --- | --- |
| Q01 | P1 | MCP 内部工具名直接进入 Provider 请求 | 已捕获请求，并核对官方命名约束；未实测真实 Provider 拒绝 |
| Q02 | P1 | 推理块及签名不能完整往返 | 模拟 SSE 确认签名丢失；真实模型影响待验证 |
| Q03 | P2 | 推理档位验证与 Provider 编译脱节 | 已复现 SDK 拒绝 `none`，并捕获 `high` 请求 |
| Q04 | P2 | 工具参数与续答封装发生字段碰撞 | 已复现 Adapter 改写合法输入；Store/CallRuntime 影响由源码确认 |
| Q05 | P2 | projection reset 只删除记录，不恢复 Working 内容 | 已用实际 Snip 路径复现 |
| Q06 | P2 | preview 返回 409 前已经写入 Working | 已用 HTTP 注入和临时数据库复现 |
| Q07 | P2 | LSP 初始化失败遗留子进程 | 已注入初始化失败，确认 Pool 关闭后进程仍存活 |
| Q08 | P2 | 输出 schema 丢失或绕过验证 | 已复现编译丢字段、缺失结构化输出仍成功 |
| Q09 | P2 | OpenAPI 与实际响应封装不一致 | 实际成功及错误响应均未通过自身 schema 校验 |
| Q10 | 质量缺口 | Kernel/LSP 输入 schema 偏弱 | 源码确认；不是所有自由输入都应收紧 |
| Q11 | 能力范围 | MCP/LSP 接入范围尚不完整 | 源码确认；扩展应由具体使用场景决定 |
| Q12 | 工程门禁 | 行为测试未进入 CI | CI 和 package scripts 确认 |
| Q13 | P2 | MCP 忽略传入时已经取消的信号 | 模拟 fetch 确认已取消请求仍被发送并完成 |

Q05、Q06 对应原审查中合并列出的上下文控制问题；Q10—Q12 为补充质量缺口，Q13 为前轮探针的补充发现。上一轮已经修复的自动审批新限制遗漏、事件日志写入异常和 Executor RPC 取消生命周期问题不作为本报告未修复项重复登记。

## 3. 根因、建议与验收

### Q01：MCP 工具命名缺少 Provider 边界转换

**原因与影响。** `mcp:server/tool` 同时承担内部 capability ID 和 Provider 工具名。请求编译直接使用它，返回调用又按名称查找权限和能力。HTTP 捕获显示 OpenAI、Anthropic 请求均携带 `mcp:test/search`；Anthropic 官方要求名称匹配 `^[a-zA-Z0-9_-]{1,128}$`，其中不允许冒号和斜线。MCP 工具进入原生工具列表后会产生不符合该契约的请求；只经 PTC 暴露的配置可以避开这条路径。

**建议。** 保留内部 ID，在 Provider 边界建立稳定、合法且检测冲突的双向映射。转换范围必须同时覆盖当前工具定义、历史 tool call、历史 tool result 和新返回调用；映射随请求快照保存，保持重试和重启一致。不能仅替换特殊字符，因为不同名称可能映射成同一字符串。不要将 Provider 别名直接当作能力授权依据。

**验收。** 同名跨服务器工具、特殊字符、长名称、工具卸载后的历史回放均正确；未知返回名不能绕过能力检查。分开记录协议模拟验证和真实 Provider 联调结果。

源码：[MCP 注册](../../src/adapters/mcp.ts#L149)、[工具编译](../../src/runtime/model.ts#L272)、[能力查找](../../src/runtime/agent.ts#L447)。规范：[Anthropic 工具定义](https://platform.claude.com/docs/en/agents-and-tools/tool-use/define-tools)。

### Q02：推理状态没有接收、存储和回传闭环

**原因与影响。** Gateway 把 Provider reasoning 简化为文本事件，Agent 仅推送 thinking 展示事件。`Sample`、存储消息和下一轮 `ModelMessage` 没有完整承载推理块、签名及原有顺序。模拟 Anthropic SSE 输入 thinking 和 signature 后，Gateway 输出中的 `signatureRetained` 为 `false`。Profile 的 `reasoningStateRoundTrip: required` 等声明缺乏执行保障。对需要推理状态往返的工具工作流，这可能破坏连续性或协议有效性；真实 Provider 上的拒绝和质量损失尚未实测。

**建议。** 贯穿 Gateway → Agent → Store → Context → 请求编译，保存有序 assistant 响应块及 Provider 必需元数据。界面展示与协议回传数据分离；签名和加密内容作为不透明数据保存，不解析或改写。压缩、编辑、Fork 尊重工具交换边界。跨 Provider fallback 明确判断状态兼容性，必需状态无法回传时明确失败。实现完成前拒绝当前无法满足的 `required` Profile，而不是仅对外声明支持。

**验收。** 含 thinking、signature、tool call 的至少两轮请求完整往返；重启后仍能回放；空 thinking、redacted thinking 不被遗漏；原始顺序和必要元数据保持；未完成响应不被提交为完整历史。只增加数据库字段而不修改上游信息丢失路径不算完成。

源码：[Gateway](../../src/runtime/model.ts#L70)、[Agent 消费](../../src/runtime/agent.ts#L377)、[模型消息合同](../../src/contracts/model.ts#L3)、[Profile 声明](../../src/config/schema.ts#L43)。规范：[Anthropic thinking](https://platform.claude.com/docs/en/build-with-claude/thinking)。

### Q03：推理档位与 Provider 参数映射不一致

**原因与影响。** generic profile 和配置验证使用通用档位列表，Anthropic 分支却直接发送 `{ effort }`。启用 thinking 与控制 effort 被混为一谈。fallback 只验证模型存在，没有验证对应设置兼容性。探针中 `none` 在发出 HTTP 前被 SDK 拒绝，错误为 `invalid anthropic provider options`；`high` 请求仅包含 `output_config.effort`，没有 thinking 配置。因此设置 high 不足以证明某个模型已经启用 thinking。

**建议。** 复用同一套模型选项解析逻辑进行配置验证和请求编译。根据已配置的 Provider／模型能力处理 thinking 模式、effort 和预算；仅在目标支持关闭推理时把 `none` 映射为关闭，无对应值时明确拒绝，不静默降低档位。主模型、fallback、compactor 和 auto-review 使用一致规则。

**验收。** 配置验证通过的组合能通过对应 SDK 参数验证；请求捕获证明实际开关、档位和预算正确；不兼容路由给出具体原因。不同模型的默认行为需按目标模型验证，不以省略参数一概代表关闭。

源码：[Profile](../../src/runtime/profile.ts#L25)、[配置验证](../../src/config/runtime.ts#L302)、[选项编译](../../src/runtime/model.ts#L236)。

### Q04：业务参数与执行续答状态共用 JSON

**原因与影响。** Store 将 `prompt/answer` 包装回 `input_json`；CallRuntime 根据字段名猜测是否解包；MCP Adapter 再根据 `arguments` 解包。合法业务参数可以与内部字段重名。探针传入 `{"arguments":{"query":"inner"},"scope":"outer","answer":"business-data"}`，实际工具参数变成 `{"query":"inner"}`，scope 丢失，answer 被当作续答数据。CallRuntime 的猜测还可能影响输入验证和资源声明。

**建议。** 原始工具参数独立保存；审批提示、用户答案、MCP `requestState` 放入独立执行状态字段。`CapabilityInvocation.arguments` 始终表示业务参数，续答信息另传。校验、审批、资源声明和执行使用同一原始参数。同步调整 Store、CallRuntime、MCP 和 ask_user 的消费者，不能只改 Adapter。迁移现有等待 Call 应依据明确状态和可验证来源，不继续通过任意 JSON 字段猜测封装。

**验收。** 同时包含 `arguments/answer/prompt` 的合法输入原样透传；直接调用、审批后调用、多轮 elicitation、重启续答均保持参数和权限判断一致。

源码：[answerCall](../../src/store/store.ts#L1620)、[originalArguments](../../src/runtime/calls.ts#L147)、[MCP 解包](../../src/adapters/mcp.ts#L135)。规范：[MCP 多轮工具请求](https://modelcontextprotocol.io/specification/2026-07-28/server/tools)。

### Q05：reset 混淆投影记录与投影状态

**原因与影响。** `projection_decisions` 是记录，Snip 内容实际在 `working_context_items`。reset 只删除前者；正常同步会保留源条目 revision 未变化的 Working 内容，单独调用 `#touchContext()` 也不能恢复它。实际生成 16 个结果、触发旧结果 Snip 后 reset，再以更大窗口准备上下文：被 Snip 条目数量仍为 1，内容仍有截短标记。

**建议。** 明确 reset 为恢复指定投影修改。在一个事务中，从当前有效 Full 条目恢复相应 Working 内容、清除 Snip 标记、更新修订并失效派生消息和请求 frame。保留 Compact 检查点、可见性和历史顺序，不把 Snip reset 扩大为撤销压缩。不支持的 stage 明确拒绝。reset 不等于永久禁用 Snip；后续运行再次满足阈值时可以重新投影。

**验收。** reset 后原文立即恢复且重启后保持；旧修订不能覆盖新状态；Compact 历史不会意外重新激活；恢复和记录处理原子完成。

源码：[resetProjection](../../src/store/store.ts#L2142)、[Working 同步](../../src/store/store.ts#L2895)、[Snip](../../src/runtime/context.ts#L63)。

### Q06：preview 复用有副作用的执行路径

**原因与影响。** preview 调用 `prepare()`，它先通过 `capture()` 同步 Todo 提醒，再保存 Working；客户端修订检查在这些操作之后。隔离 HTTP 探针收到 409，但 Working revision 已从 4 变成 5。即使把路由修订检查前移，成功 preview 仍然会写入。

**建议。** 将纯上下文计算与持久化发布分开。preview 读取快照、校验修订、生成候选内容，全程不写入；实际执行显式提交，并在提交时校验修订。需要预览的 Todo 提醒作为候选内容计算。preview 与执行复用模型选项、工具 schema 和预算计算，避免预览与实际请求不一致。

**验收。** 成功、409 和计算失败均不改变数据库、事件序号或 Working revision；相同快照和配置下，预览与实际执行的候选上下文一致。

源码：[preview](../../src/http/server.ts#L388)、[capture/prepare](../../src/runtime/context.ts#L42)、[Working 发布](../../src/store/store.ts#L1925)。

### Q07：LSP 初始化失败后失去进程所有权

**原因与影响。** 子进程在 Promise 内创建，只有 initialize 成功才返回进程引用。失败后的清理依赖同一个 rejected Promise，拿不到进程；缓存删除后 Pool 也失去引用。使用真实模拟子进程并注入 initialize 拒绝后，`pool.close()` 返回，但探针观察到 `aliveAfterPoolClose=true`、`closed=false`。探针随后主动清理进程。

**建议。** 在持有 `LspProcess` 引用的创建作用域中包围初始化；初始化拒绝、超时或发送 initialized 失败时，等待已有关闭逻辑完成后重新抛出原始错误。清理失败另外记录，不替换初始化原因。删除缓存时确认仍是本次创建对应的条目。无需引入额外重试管理层。

**验收。** initialize 拒绝、超时、进程提前退出及初始化期间 Pool 关闭都不遗留进程；失败后下一次调用能够创建新实例。

源码：[LspPool 初始化](../../src/adapters/lsp.ts#L59)、[进程关闭](../../src/execution/lsp-process.ts#L82)。

### Q08：输出 schema 的保存与校验语义不完整

**原因与影响。** Agent 收集 outputSchema，但请求编译重建工具定义时只选择 id、description、inputSchema。Registry 仅在 `content.structured_content` 存在时校验，缺失数据反而跳过验证，并把 MCP 特有包装隐含在通用层。探针确认编译结果没有 outputSchema，声明必需 count 的工具返回纯文本包装仍成功。

**建议。** 明确输出 schema 对应哪个字段，并在能力输出合同中承载该字段。声明 schema 的成功结果必须提供匹配数据；缺失或错误类型都不能记为成功。工具失败结果保留真实错误，避免成功结果校验覆盖原错误。工具目录和内部快照保留定义；Provider 请求只发送其支持字段，必要时通过工具说明或发现结果向模型解释返回结构。

MCP 的 outputSchema 校验服务端 structuredContent，不等于模型的 structured output，也不能据此假定所有原生 Provider 接受 outputSchema 字段。

**验收。** 合法对象／数组通过；缺失输出和不匹配结果失败；工具执行错误保持原义；内部快照不丢失定义；Provider wire 不包含不支持的字段。

源码：[模型编译](../../src/runtime/model.ts#L146)、[Registry 校验](../../src/runtime/capabilities.ts#L155)、[能力输出合同](../../src/contracts/capability.ts#L34)。规范：[MCP 输出 schema](https://modelcontextprotocol.io/specification/2026-07-28/server/tools#output-schema)。

### Q09：HTTP 实现和 OpenAPI 分别维护

**原因与影响。** 响应由 Handler、错误处理器和 preSerialization 共同生成，OpenAPI 另按路径规则推导。实际 envelope 的 correlation_id、错误的 retryable 未写入 schema，文档仍写 request_id，同时禁止额外字段。实际成功和错误响应都因 correlation_id 未通过自身 schema 校验。统一 `data: {}` 也无法生成可靠实体类型。

**建议。** 先修正公共 envelope，准确描述不同响应的字段和必需性；在路由处明确声明请求、状态码和响应 schema，并让运行时与 OpenAPI 复用。逐步补齐核心实体、分页、过滤、幂等及修订参数，减少按 URL 后缀推断。SSE、二进制、Range 和无正文响应分别定义。契约测试校验最终序列化响应，同时避免序列化器静默删字段掩盖实现偏差。

**验收。** 实际成功、校验错误、权限错误、409、503 和 404 响应均符合对应 schema；生成客户端能读取实际字段；接口清单与注册路由一致。优先修复契约，不为统一命名顺带改变现有客户端字段。

源码：[实际错误响应](../../src/http/server.ts#L47)、[响应规范化](../../src/http/server.ts#L91)、[OpenAPI](../../src/http/server.ts#L1024)、[响应推导](../../src/http/server.ts#L1203)。

### Q10：复杂工具输入定义不足

**原因与影响。** Kernel 工具统一允许额外字段；LSP params 是任意对象，模型需要自行掌握方法参数、位置和文档版本。基本 JSON 形状合法不代表协议调用正确。自由输入本身不必然是缺陷，例如 system_echo 本来就应接受任意对象。

**建议。** 对普通 Kernel 工具明确字段和未知参数行为；对 system_echo 等保留必要开放性。LSP 按已支持 method 提供必需参数、位置单位、版本要求和描述，可采用分支 schema 或清晰的语义工具入口。选择一种足够表达现有方法的形式，不同时维护多套相同功能的定义。第三方 MCP schema 不应未经语义判断就被强制收紧。

**验收。** 拼错的普通工具参数在发送前被拒绝；合法自由输入仍有效；LSP 常用方法不依赖模型猜测必填字段。

源码：[Kernel 定义](../../src/runtime/kernel-capabilities.ts#L213)、[LSP schema](../../src/adapters/lsp.ts#L110)。

### Q11：MCP/LSP 接入范围需明确

**原因与影响。** 模型侧 MCP 能力主要来自 tools/list 和 tools/call；LSP 初始化发送空客户端 capabilities，服务端请求统一拒绝。已有实现不能据此宣称完整支持资源、提示词、工具动态更新或所有语言服务器工作流。未实现全部可选能力不自动构成协议违规。

**建议。** 明确并公布当前支持矩阵。按实际目标服务器决定是否增加 MCP resources/prompts、工具刷新，以及 LSP 能力发现、文档同步和必要服务端回调。工具集合变化从下一次适合的模型请求生效，保留正在执行请求的快照和权限约束。仅声明真正实现的客户端能力；暂不支持的能力给出明确诊断。

**验收。** 对选定服务器完成可观察的业务流程，例如发现并调用工具、读取目标资源，或打开／修改文档后获得正确诊断；不以连接或 initialize 成功代替能力验证。具体扩展范围仍待产品需求确认。

源码：[MCP 工具注册](../../src/adapters/mcp.ts#L144)、[启动发现](../../src/core/host.ts#L100)、[LSP 初始化](../../src/adapters/lsp.ts#L61)、[服务端请求处理](../../src/execution/lsp-process.ts#L141)。

### Q12：行为回归未形成自动门禁

**原因与影响。** package.json 没有正式 test 入口；当前 CI 执行 secret scan、typecheck、lint 和 build，没有运行 scripts/test-*.mjs。类型正确无法证明协议字段保留、取消生效、进程清理或 HTTP envelope 一致。本轮 123 项已有测试通过，也不能覆盖新增发现。

**建议。** 增加正式测试入口并接入 CI，把本报告已复现条件固化为跨层回归测试。使用本地 HTTP、临时数据库和模拟子进程，不依赖真实凭据。进程生命周期覆盖 Windows 和 Linux；真实 Provider／MCP／LSP 联调单独记录。不要为每行实现机械增加镜像测试。

**验收。** 缺陷在修复前能被对应测试捕获，修复后通过；PR 自动执行这些测试，失败能阻止合入。已有测试无需因文档变更反复运行。

源码：[package scripts](../../package.json)、[CI](../../.github/workflows/ci.yml)。

### Q13：MCP 提前取消未生效

**原因与影响。** McpClient.request 注册 abort 监听，但没有读取信号已经 aborted 的状态；事件不会因晚注册而重放。模拟 fetch 探针中，已经取消的信号仍触发 1 次请求并正常完成。该结果证明客户端边界缺陷，不代表所有上层 Call 路径都会发出该请求；CallRuntime 本身还有执行前取消检查。

**建议。** 请求前检查取消状态，再正确关联调用者信号与超时；所有结束路径清理监听器和计时器，保留取消原因。不增加自动重试，以免已发生外部副作用的调用重复执行。

**验收。** 提前取消时零请求；执行中取消可终止等待；完成后不残留监听器；超时与用户取消可区分。

源码：[MCP 请求](../../src/adapters/mcp.ts#L69)、[上层取消检查](../../src/runtime/calls.ts#L74)。

## 4. 实施顺序与边界

1. 固化已有复现条件并接入 CI，建立可失败的行为门禁。
2. 修复 Provider 命名、MCP 原始参数和推理选项映射。命名转换必须贯穿历史与返回路径，参数分离必须贯穿存储与消费者。
3. 将推理状态往返作为独立的跨层改动实施，覆盖存储迁移、重启、Fork、Compact 和跨路由兼容性；避免与大型重构捆绑。
4. 分别交付 reset/preview、LSP 清理、MCP 取消、输出验证和 HTTP 契约修复，运行各自相关测试。
5. 正确性问题关闭后，再按具体使用场景决定 Q10/Q11 的能力增强范围。

每项交付需要记录代码提交、变更范围、测试命令和真实联调边界。涉及数据库或模型消息格式时明确迁移方案；只有本地模拟验证时不得标记为真实服务验收通过。本文不要求一次重写模型抽象、路由框架或整个外部集成层。

## 5. 本次文档整理

按照用户确认的命名规则，新专题使用 `docs/YYYY-MM-DD-NN/`，文件名使用小写短横线；同一任务相关文档可以共享批次目录。

| 原路径 | 新路径 | 处理 |
| --- | --- | --- |
| `docs/2026-09-19/current-system-architecture.md` | `docs/2026-09-19-01/current-system-architecture.md` | 补齐日期批次，保留架构快照内容及原基线 |
| `docs/DOCUMENT-LIFECYCLE.md` | `docs/document-lifecycle.md` | 治理文档小写命名，并补充当前规则 |

这是当前文档的路径规范化，不是退出当前文档区的历史归档。已同步当前入口引用；`waste/` 中的旧路径记录保留历史语义。根目录 README.md、AGENTS.md、CLAUDE.md、CONTEXT.md 保留稳定名称；被忽略的本地采集数据、生成物和第三方源码副本不作为当前文档迁移对象。
