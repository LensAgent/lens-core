# Agent Loop 与状态机

## 1. 一次 Run

```text
idle
  → running
  → LLM response / stream
  → tool-call pending
  → approval 或 user input（如需要）
  → capability execution
  → 回到 running
  → completed / failed
```

有 Plan 时，Run 必须从已批准的 Plan 开始；没有 Plan 时，权限策略可以直接允许执行，但仍自动生成最小追溯。

## 2. 合法迁移

- `idle → running`：用户启动新 Run，或批准后开始执行。
- `running → waiting_approval`：调用需要用户确认或 review 结果为 `ask`。
- `running → waiting_input`：需要用户输入、选择或确认下一步。
- `running → interrupting`：用户发起中断或取消。
- `running → completed`：Run 正常完成。
- `running → failed`：不可恢复错误、provider 失败或执行失败。
- `waiting_approval / waiting_input → running`：用户解决等待原因。
- `waiting_approval / waiting_input → interrupting`：用户要求中断或取消。
- `interrupting → idle`：暂停或中断完成，Thread 可继续创建新 Run。
- `interrupting → cancelled`：取消完成，当前 Run 不再继续。
- `completed / failed / cancelled → idle`：Thread 接受下一轮用户请求。

非法迁移必须拒绝并产生事件。

## 3. 中断与重试

中断先展示当前 LLM/tool/command，确认后等待活动归零。取消不能绕过正在执行的外部进程收束。

Retry 永远派生新 Run，保留原始 Run、payload、副作用和失败原因。用户必须选择要重试的步骤，查看 payload 与预期副作用，并再次确认；不得自动重放外部副作用。

## 4. 事件优先

状态是可查询的当前投影，事件是事实来源。状态迁移、等待原因、审批、调用、输出和最终影响都进入事件流，保证 API 断线后可恢复。
