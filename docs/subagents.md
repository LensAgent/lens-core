# Subagent

## 1. 独立 Agent

subagent 是独立 Agent 实例，拥有自己的 Context、Compression、Plan、权限、provider/model、MCP/tool/skill、事件和 Thread。默认使用全新对话 Context，只有显式传入的 Context snapshot refs 才共享。

subagent 自动应用 Lens runtime defaults、project rules 和安全权限基线。调用方有效 provider/model 与 tool policy 以 snapshot 继承，用户或 policy 可以显式覆盖；继承关系进入事件。

## 2. 资源限制

- 默认最大嵌套深度：2；
- 默认最大并发：5；
- 每个 subagent 拥有独立 token/time/provider 预算；
- 一次主 Agent 调用树同时有总预算上限；任一上限触发后停止创建新调用。

用户可在 global、project、Agent、task 层进一步收紧限制，subagent 不能自行放宽。

## 3. Commands

用户与主 Agent 共用同一个 typed `subagent-run` command，区别由 actor 和 policy 表达。输入包括：

- 任务目标；
- 可选 Context snapshot refs；
- 可选 provider/model override；
- 可选 tool/MCP/skill policy override；
- budget、depth、label 等控制字段。

完成后由 subagent 产生 `subagent-answer`；主 Agent 使用 `subagent-answer-get` 获取结构化结果和 Thread/event refs。完整原始结果留在 subagent Thread；只有用户确认后的有效修订版才进入主 Agent 的有效 Context。

## 4. 控制动作

- 用户可以查看和修改 subagent Context、最后一次 Compression、Plan、调用及返回；规则与主 Agent 相同。
- subagent 静态时可切换 provider/model，并记录模型边界事件。
- 消息可选择作为下一次尚未开始的 LLM 调用引导，或作为下一轮对话输入；不改写正在执行的调用。
- 用户可以单独中断 subagent。中断父 Agent 时，UI 必须让用户选择“仅父级”或“父级及子级”，并记录选择。
- subagent 完成通过最终回复和事件进度通知，不定义增量答案协议。
