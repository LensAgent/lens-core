# Lens Harness · PLAN 06 — 本地 Worker、Workspace 与 Recovery

日期：2026-08-18

## 0. 目标

只把 Lens 当前“本地单设备执行”做好。

不设计：

- Remote Execution
- distributed worker
- RemoteExecutionPort
- Speculation
- Sandbox Grant
- WASI
- staged speculative workspace

---

## 1. Remote Execution 定义与处理

此前计划中的 Remote Execution 指：

> Lens 把某个 Tool/Operation 派发到另一台机器或远程 worker，由远端执行后把 Result/Artifact 返回 Lens。

它**不是**：

> 外界通过 HTTP/UI/API 控制本地 Lens。

本项目当前没有远程 worker 需求，因此 Remote Execution 相关设计全部删除。

现有：

- HTTP Access
- lens-facet
- CLI/客户端访问

属于控制面，不属于 Remote Execution。

---

## 2. Workspace

当前只需要稳定定义本地 workspace root。

保留：

- normalized workspace root
- Artifact directory
- file path normalization
- workspace-relative ResourceClaim

暂不增加：

- workspace_id
- snapshot state machine
- overlay
- staged workspace
- write lease system
- remote workspace

如果以后多 workspace 成为真实需求，再增加 identity。

---

## 3. Worker

v1 Worker 继续是普通 OS 子进程。

需要明确：

- command
- args
- cwd
- env
- timeout
- cancel
- stdout/stderr limit
- total output limit
- exit code
- signal
- Artifact output
- protocol parse failure

不要称其为 Sandbox。

---

## 4. Worker 生命周期

不新增 Worker 状态表。

Call 是 Worker execution 的持久化 authority。

运行时内存只保存：

- child process handle
- AbortController
- temporary buffers

进程退出后结果回写 Call。

---

## 5. Timeout / Cancel

### Timeout

- 发出终止。
- 如果无法确认外部副作用是否发生，Call `outcome_unknown=true`。
- 不自动重试有副作用的命令。

### Cancel

- 用户取消 Call/Run 时向 child process 发取消。
- 终止整个 process tree（平台能力允许时）。
- 最终状态写入 Call outcome。

---

## 6. Recovery

因为 Worker 是本地进程，Lens crash 后旧 child process 的状态可能无法可靠获取。

启动恢复规则保持简单：

- QUEUED Call：重新调度。
- RUNNING Call：标记 interrupted / outcome_unknown（按 Effect 决定）。
- PREPARED/RUNNING ModelAttempt：按模型请求恢复规则终结或 retry。
- READY Run：重新 kick。
- WAITING Run：重新从当前 Call / pending input 推导。

不建立 Transition Journal 或 Outbox。

---

## 7. Artifact 落盘

保持：

```text
Adapter output
→ temporary/staged file
→ validate digest/size/type
→ Store commit
→ final Artifact reference
```

如果 Store commit 失败，清理临时 Artifact。

不建立复杂 staged workspace。

---

## 8. 平台差异

当前支持目标：

- Windows x64
- Linux x64
- macOS x64
- macOS arm64

只处理 Worker 运行必需差异：

- process spawn
- path normalization
- signal/termination
- process-tree kill
- file semantics

Sandbox 级隔离后移。

---

## 9. Speculation

全部移至 `plan_08.md`。

当前阶段没有：

- SpeculationProposal
- speculative model call
- speculative tool execution
- commit barrier
- staged speculative receipt

---

## 10. Definition of Done

1. Lens 只执行本地 Worker。
2. 没有 RemoteExecutionPort / remote worker。
3. Workspace 只保留必要 root/path 语义。
4. Worker 不被描述为 Sandbox。
5. Crash/timeout/cancel 有明确 Call outcome/outcome_unknown。
6. 不增加额外 execution state table。
7. Speculation 全部延期。
