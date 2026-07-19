# 领域模型

## 1. 层级关系

```text
Project
└─ Task
   └─ Thread
      ├─ Agent（主 Agent 或 subagent）
      │  └─ Run
      ├─ Context / Compression / Revision
      ├─ Plan
      └─ Call / Result / Approval
```

## 2. 核心对象

| 对象 | 含义 | 关键约束 |
|---|---|---|
| Project | 工作区、项目规则和持久配置边界 | 可有多个 Task |
| Task | 用户目标及其最小追溯范围 | 可有多个 Thread |
| Thread | 连续对话、事件和 Run 的承载 | Run 结束后可复用 |
| Agent | 执行主体 | 拥有独立 Context、权限、模型和事件视图 |
| Run | 一次执行尝试 | `completed`、`failed`、`cancelled` 为终态 |
| Context | Agent 当前有效信息 | 按优先级合成，revision 不覆盖原始事件 |
| Compression | Context 压缩结果 | 每个 Agent 只修改最后一次，原始版本保留 |
| Plan | 可选执行工作流 | 有 Plan 时执行前必须批准 |
| Call | MCP/tool/skill/function 调用 | 先 pending，再风险判断和审批 |
| Approval | 规则或用户对调用的处理结果 | 与 Access、Risk 分离 |
| Policy | global 到 single-call 的规则 | 后层可覆盖前层，必须显示原因 |
| Event | 不可变领域事实 | 所有 revision 和重试都追加新事件 |

## 3. Agent 状态

公开状态为：

`idle`、`running`、`waiting_approval`、`waiting_input`、`interrupting`、`completed`、`failed`、`cancelled`。

- `idle`、`waiting_approval`、`waiting_input` 可编辑；等待态没有正在执行的 LLM/tool/command。
- `running`、`interrupting` 不可编辑。
- `completed`、`failed`、`cancelled` 是当前 Run 的终态，不关闭 Thread。
- 取消先进入 `interrupting`，安全停止后进入 `cancelled`。

## 4. 身份与关联

每个事件至少关联 `projectId`、`taskId`、`threadId`、`agentId` 和适用时的 `runId`。subagent 另有 `parentAgentId`、`parentRunId`、`depth` 和 Context/config snapshot 引用。
