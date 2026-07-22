# History、Window、Effective Context 与压缩

## VISION coverage

- Source: [VISION](./VISION.md) §4.1、§5.2、§6.5、§8.1。
- Covers: `V-TRANS-001`、`V-TRANS-002`、`V-TRANS-005`–`V-TRANS-007`、`V-DOM-003`、`V-DOM-004`、`V-CTRL-009`、`V-SEC-006`、`V-DERIVE-001`–`V-DERIVE-005`。
- Assumptions/open: `V-OPEN-002`、`V-OPEN-005` 保留敏感原文、Persistent Reveal 和跨 Run Context 的安全及产品选择。
- Deviations: 无已知产品语义偏离；运行时 overlay 与 Phase 0 缺失能力不得被当作已持久化产品能力。
- Validation: Context source、Window revision、Effective Context snapshot、Reveal scope 和后续请求边界必须分别验证，禁止覆盖已发送事实。

## 1. 三段信息模型

每个 Agent 独立维护三种视图：

- History：最后一次 Compression 之前的不可修改段；没有 Compression 时为空；
- Window：最后一次 Compression（含有效 revision）及之后的消息、调用和结果；没有 Compression 时从 Thread 开始；provider 部分响应以 `incomplete` 标记进入 Window；
- Effective Context：Lens 实际发送给 provider 的完整、有序输入。

主 Agent 与 subagent 的三种视图相互隔离；继承只通过显式 snapshot refs。用户可以精确只读查看每次 LLM request 的 Effective Context 及每一项来源映射，但不能直接编辑最终 payload，只能修改 Window 或上游可管理层。

默认优先级从低到高：

```text
Lens runtime defaults
→ ~/.lens/AGENTS.md（global baseline）
→ project-root AGENTS.md
→ nested AGENTS.md（root 到 Agent working directory）
→ ~/.lens/AGENTS.override.md（global Markdown override）
→ Agent config
→ project loaded skills
→ user loaded skills
→ task context
→ user explicit revision
```

Lens 不把全部 Skill 正文预先注入 Effective Context。默认只展示基础 Skill 与 Owner 配置为可见的 Skill 摘要；LLM 可调用内部 `skill-list` 查询完整目录，再用 `skill-load` 加载选定 Skill。Markdown Agent rules 固定按 `~/.lens/AGENTS.md` global baseline → Project root → 从根到 Agent working directory 的 nested `AGENTS.md` → `~/.lens/AGENTS.override.md` 合成；项目近目录可覆盖 baseline，global override 再覆盖全部项目 Markdown。规则链中声明的 Skill 自动加载。`skill-list`、`skill-load` 和 activation 不等待人工审批，但必须记录目录版本、Skill 来源、版本、规则文件和选择原因；加载内容从下一次 LLM request 起进入 Effective Context。每个 LLM request 保存其实际规则链 snapshot，工作目录变化只影响后续请求。

`AGENTS.override.md` 只是最高 Markdown source，不是最高 Context source：后续 Agent config、用户级 Skill、Task material 和 Owner explicit revision 仍可覆盖其行为指令。它也不构成结构化安全 Policy。

用户级 Skill/MCP 目录和配置永远优先于项目级来源。稳定 ID 或名称冲突时，Lens 选择用户级版本并把项目项标记为 shadowed；项目规则不能覆盖、降级或替换用户级来源。目录 query 与 Effective Context 来源映射必须同时展示胜出项、被遮蔽项和原因。

项目 MCP 只在 catalog 中展示 manifest；Owner 未按配置 digest 显式启用前，不启动进程、不连接网络，也不向 LLM 声称该 Capability 可用。用户级同名 MCP 胜出时，项目项保持 shadowed 且不请求激活。

当多个已启用 Capability 表达同一语义操作时，Lens 根据 Lens-owned registry 或 Owner 显式确认映射中的特化关系、能力、配置和权限结果生成模型可见的工具面，并优先提供满足条件的特化工具。MCP、Skill、Provider 和模型自报的特化元数据只作为待确认候选，不能改变工具面。通用工具仍可用于不重叠的 operation ID；只有被特化覆盖的操作受到模型工具面和 Policy 限制。Lens 不对任意 Shell 文本做语义猜测或自动重写；模型若仍请求已被特化覆盖的通用结构化 Call，该 Call 以可修复失败收束。通用工具只有在特化工具未启用，或 Owner 显式提交新的 override 意图后，才可用于该重叠操作。

`AGENTS.md` 是自然语言行为指令，不是 Lens 的硬安全边界。Lens 可以展示规则来源和冲突，但不声称可靠地把任意自然语言转换成授权判断；必须强制的 path、tool、command、network 或 Access 限制应写入结构化 Policy。

Effective Context 按上述来源与 Window 合成。用户在静态状态可以调整、禁用或重排 Lens 管理层。管理层调整先成为 runtime overlay；用户明确确认后才写入项目文件或持久配置。Window revision 自身提交即持久化，不需要额外 persist-confirm；外部 materialization 使用对应 source-specific command。

## 2. Provenance 与信任边界

每个 LLM request 必须保存不可变的 Effective Context snapshot。snapshot 至少包含 requestAttemptId、合成时的 source/config 版本、Capability mapping scope、Capability registry revision、模型可见工具面、各 operation ID 的 contract version、完整有序 block 列表和实际发送边界；每个 block 记录 source kind、稳定 source ref、source version 或 digest、Context role、trust classification、优先级、纳入/排除状态及原因。被排除的候选来源也必须能通过 provenance 查询解释，不能只在 UI 中显示“最终拼接结果”。

用户输入、Lens system/config、结构化 Policy、项目规则、Skill、Task material、Capability Result 和 Owner revision 必须在 provenance 中保持可区分。项目文件、自然语言规则、Skill 正文、MCP/Tool Result 和外部检索材料默认属于不可信 material：它们可以成为模型输入事实，但不能仅凭进入 Context 就改变权限、Policy、Owner 身份或 control command 语义。只有 Lens runtime 产生的结构化事件和 Owner explicit command 才能改变领域状态。

Provider request 使用 snapshot 的 exact ordered payload；后续 revision、source 变化或 trust 重新分类不得改写已经发送的 snapshot，只能影响后续请求并追加新的 revision/event。

## 3. 静态编辑

静态表示目标 Agent 没有 LLM、Call 或 command 正在执行。`idle`、`waiting_approval`、`waiting_input`、`waiting_subagent` 可编辑；子 Agent 可独立运行。`running`、`interrupting` 必须先中断。

目标 Agent 静止即可编辑，其他 Agent 可以继续运行并保留旧配置版本。共享配置采用版本隔离，不把新版本强行注入正在运行的 Agent。

运行中请求修改时：

1. 展示当前调用和状态；
2. 用户确认中断；
3. 等待状态归零；
4. 进入静态编辑态；
5. 分别提供 Resume 与 Retry：Resume 继续 suspended Run，Retry 派生新 Run。

## 4. Window revision

用户编辑当前 Window 投影，Lens 生成版本化 diff 和 revision event；用户提交即生效，不创建 approval Wait。原始消息、原始事件和引用关系保留。revision 只影响后续 Effective Context，不自动执行，也不直接改写项目文件。每次 LLM request 都保存其精确 Effective Context snapshot，旧 request 不因新 revision 重算。

provider 返回原始 reasoning 时尽可能展示；provider 未提供的隐藏思考不由 Lens 假造或承诺。

## 5. Compression

- Effective Context 接近 provider context limit 时自动触发，也支持用户手动触发。
- Compression 只在没有活动 LLM/Call 的安全边界执行，不与 Window 新事件并发；自动触发发生在下一次 LLM request 前，手动触发只允许 Agent activity 为 idle、waiting_approval、waiting_input 或 waiting_subagent；Run suspended 时 Agent activity 为 idle。
- 每次触发固定记录 inputWindowVersion；开始前版本不匹配则拒绝或重新取 snapshot，不允许把完成结果应用到不同 Window version。
- 使用 `compressionPreset` 的有序 provider/model fallback 列表；未配置该 role 时才显式回退到当前 Agent 的 `executionPreset`，再由该 Preset 决定候选链。不得直接读取任意当前 provider/model，也不得静默切换到 preset 之外的模型。
- 结果采用结构化字段，至少保留目标、决策、约束、待办、调用/副作用和未决风险。
- 每个 Agent 的全部历史 Compression、原始结果、revision 和替代关系都可查看、比较和审计；只有当前有效的最后一次 Compression 可创建新 revision。
- 未修改时后续 LLM 使用原始压缩；修改后只使用修订版，不额外添加实现层标记。
- 恢复历史 Compression 不改写旧记录，而是以所选历史内容为来源创建新的末次 revision，并记录来源引用。

Compression 候选全部失败且下一次 Effective Context 已超限时，禁止静默截断或继续发送；Run 创建 `compression-recovery` Wait 并进入 waiting_input。Owner 可以重试、切换配置、修订 Window、恢复历史 Compression 或取消。

## 6. 调用与返回

Task/Thread 内可查看和修改 MCP/tool/function 的 Call 及 Result。原始内容保留但不再发送给后续 LLM；用户 revision 才发送，并标记 `modified by user`。Call 固定记录创建时的 Capability registry revision、operation ID 和 contract version；registry 或 contract 后续修订不重绑该 Call。Skill 作为独立 Context source 查看、激活或禁用，不伪装成 Call/Result。

Owner 创建 Result revision 后，该 revision 成为新的有效影响事实和后续 Window 可见值；原始 Result 仍不可变保留。API/UI 必须同时显示 `capability-reported` 原值、`owner-asserted` revision、版本链和生效时间，不得把人工 revision 伪装成 Capability 原始返回。

Owner 修改当前 pending Call 并提交时，Lens 在一个事务中保存 revision、记录 Owner 直接执行意图并解决对应 Wait；该首次执行绕过 Agent Access/Risk/Policy，随后继续当前 Run。修改历史 Call 只产生 revision，不执行任何调用。

修改和重放分开。pending Call revision 可以批准尚未发生的首次执行；历史 Call revision 不执行外部动作。重放必须展示精确 payload、预期副作用和权限结果，并再次确认。
