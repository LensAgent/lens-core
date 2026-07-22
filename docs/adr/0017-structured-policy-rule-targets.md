# 0017 · Policy 使用结构化 rule target

**Status:** accepted（2026-07-22）

**VISION landing:** [VISION](../VISION.md) · `V-CTRL-001`、`V-CTRL-005`、`V-CTRL-009`、`V-SEC-001`

## Context

Policy 必须能够限制 operation、Capability、路径、命令和网络/服务目标。若把 rule target 表达成任意自然语言、正则或 Shell 文本相似度，匹配结果难以解释、审计和稳定测试，也可能把不可信 material 误变成授权。

## Decision

Policy 的 `rule target` 使用带 discriminator 的结构化 selector，由 schema 明确允许的字段表达 `operationId`、Capability/tool、路径、命令或 network/service target。首条纵切只实现三类可验证的精确 typed value：`operationId`、Capability/tool 和规范化 workspace-relative path；路径必须拒绝 NUL、绝对路径、Windows drive/UNC 路径以及归一化后越出 workspace 的 `..`。符号链接解析、目标身份绑定和 TOCTOU 防护属于实际 adapter 的执行责任；adapter 无法提供时只能进入保守的 `ask` 或拒绝。`command` 与 `network/service` 保留在长期 selector 模型中，但延期到真实 Shell、进程和网络 adapter 出现后再实现。不支持的 selector、未定义字段、任意自然语言、正则和 Shell 文本相似度不得参与授权，schema 校验失败必须显式拒绝或进入保守的 `ask`，不得静默忽略。Selector 的详细字段、有限匹配器和同层冲突优先级通过后续版本化 schema 继续细化。

## Consequences

权限命中可以展示规范化 target、匹配字段、Policy scope/version 和原因，并可由事件重建。Policy 不再接受一个无法解释的自由格式 `match` 字符串；复杂命令限制必须拆成结构化 command target，而不是让规则引擎解析任意 Shell。首条纵切不会假装支持尚未存在 adapter 边界的 command 或 network/service target；未来增加 selector 类型或 matcher 必须经过 schema revision，并保持旧 Policy/request 的历史语义不变。

## Revisit triggers

首个 Policy aggregate 和真实 Shell、文件、网络规则纵切完成后，若精确 typed value 无法覆盖实际需求，再以新 schema revision 评估有限 glob、前缀或 token matcher；任何 matcher 扩展都必须先完成误匹配、注入和审计验证。
