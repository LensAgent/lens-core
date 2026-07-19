# Context、压缩与信息控制

## 1. Context 范围

每个 Agent 的 Context 覆盖当前 Task/Thread 从开始或最近一次压缩点到最新。主 Agent 与 subagent 的 Context 独立；多 Agent 展示各自视图和继承关系。

默认优先级从低到高：

```text
Lens runtime defaults
→ project rules
→ Agent config
→ skill
→ task context
→ user explicit revision
```

用户在静态状态可以调整、禁用或重排 Lens 管理层。普通修改先成为 runtime overlay；用户明确确认后才写入项目文件或持久配置。

## 2. 静态编辑

静态表示没有 LLM 调用、tool/command 执行或 AI 工作。`idle`、`waiting_approval`、`waiting_input` 可编辑；`running`、`interrupting` 必须先中断。

目标 Agent 静止即可编辑，其他 Agent 可以继续运行并保留旧配置版本。共享配置采用版本隔离，不把新版本强行注入正在运行的 Agent。

运行中请求修改时：

1. 展示当前调用和状态；
2. 用户确认中断；
3. 等待状态归零；
4. 进入静态编辑态；
5. 分别提供继续与重试。

## 3. Context revision

用户编辑当前渲染投影，Lens 生成版本化 diff 和 revision event。原始消息、原始事件和引用关系保留。revision 只影响后续 LLM，不自动重算、不自动执行，也不直接改写项目文件。

provider 返回原始 reasoning 时尽可能展示；provider 未提供的隐藏思考不由 Lens 假造或承诺。

## 4. Compression

- Context 接近 provider context limit 时自动触发，也支持用户手动触发。
- 使用用户可配置的 compression LLM；未配置时沿用当前 Agent 的 provider/model。
- 结果采用结构化字段，至少保留目标、决策、约束、待办、调用/副作用和未决风险。
- 每个 Agent 只允许查看和修改最后一次压缩；原始压缩永久保留，可对比和恢复。
- 未修改时后续 LLM 使用原始压缩；修改后只使用修订版，不额外添加实现层标记。

## 5. 调用与返回

Task/Thread 内可查看和修改 MCP/tool/skill/function 的调用及返回。原始内容保留但不再发送给后续 LLM；用户 revision 才发送，并标记 `modified by user`。

修改和重放分开。重放必须展示精确 payload、预期副作用和权限结果，并再次确认；修改本身不执行外部动作。
