# Phase 0 · Harness 收尾复盘

> 状态：功能 DoD 已完成；发布闭环 provisional，等待输入校验与工具 dispatch 的双人专项 review。
> 基线：`dev@c0de98e`（Phase 0 PR 已合入 `dev`）。

## 1. 目标与结果

Phase 0 验证了最小的模型–工具协作循环、错误恢复和 HTTP 命令/查询 + SSE 事件闭环。

已交付：

- Harness 循环、typed `ModelPort`、ToolRegistry 和 deterministic `echo` tool；
- 工具不存在、参数非法、工具异常、结果不可序列化和模型响应非法时的可恢复反馈；
- `MODEL_UNAVAILABLE`、内部故障和协作式 cancel 的终态处理；
- Express HTTP adapter、Run history、SSE replay/live 和 `Last-Event-ID`；
- 单 Run Demo CLI，支持人类时间线、NDJSON、stdin、verbose 和 Ctrl-C cancel。

## 2. 验证证据

以下命令在 `dev@c0de98e` 通过：

```bash
pnpm typecheck
pnpm build
pnpm test
pnpm demo -- "phase0 smoke"
pnpm --silent demo -- --json "phase0 smoke"
```

测试结果：3 个测试文件、25 个测试全部通过；包含 Harness、HTTP/SSE 和 CLI 进程级集成测试。

功能验收覆盖：

- 无工具调用完成 Run；
- echo 工具成功闭环；
- 非法工具调用和模型响应反馈后继续；
- 工具异常与不可序列化结果继续运行；
- model unavailable、内部故障和 cancel 产生唯一终态；
- HTTP 错误、SSE replay/live、history、断线行为和 CLI 输出/退出码。

## 3. 明确边界

本阶段不包含真实 Provider、文件/进程/网络工具、人工审批、暂停/恢复、多 Run 并发、SQLite 持久化、远程访问、认证、Conversation 和全局 Event envelope。

Phase 0 的 `protocolVersion: "0.1"` 精简 Run-scoped envelope 只服务本阶段闭环；后续接入 Project、Task、Thread、Agent 或长期事件库时，另行设计版本化迁移。

## 4. 发布阻塞 review

两位非作者真人需要逐行审查以下全部输入边界：

1. HTTP JSON body、task 和 `Last-Event-ID`；
2. CLI argv 和 stdin；
3. 模型结果与 `toolCall` 归一化；
4. Ajv schema 校验与 ToolRegistry dispatch。

| Reviewer | 范围 | 结果 | 证据 |
|---|---|---|---|
| Reviewer A | 四组输入边界 | [ ] 待签字 | PR review 链接 / 日期 |
| Reviewer B | 四组输入边界 | [ ] 待签字 | PR review 链接 / 日期 |

处理规则：

- 输入绕过、工具越权、敏感信息泄露等阻塞问题必须修复，并增加回归测试；
- 非阻塞建议记录到本 retro 或后续任务；
- 两位 reviewer 签字前，不把 Phase 0 标记为完整发布完成。

## 5. 保留的未决项

真实 Provider、工具 timeout、最大轮次、多工具调用、EventStore 持久化、远程访问、全局 Event envelope、产品级工具链和 Conversation 继续保留在 [OPEN-DECISIONS](../OPEN-DECISIONS.md)，本次不提前固化。

## 6. 收尾条件

- [x] 功能 DoD 和自动化验证完成；
- [x] Phase 0 已合入 `dev`；
- [x] README、AGENTS、CLAUDE 和 Phase 0 设计状态一致；
- [x] CONTEXT 只保留术语与关系，不承载 Phase 0 协议细节；
- [ ] 两位非作者真人完成四组输入边界专项 review；
- [ ] 所有阻塞 review finding 已修复并重新验证。
