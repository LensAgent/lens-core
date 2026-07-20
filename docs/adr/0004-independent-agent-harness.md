# 0004 · Lens 自己实现独立 Agent harness

**Status:** accepted（2026-07-19）

**VISION landing:** [VISION](../VISION.md) · `V-PROD-001`–`V-PROD-003`

## Context

Lens 需要对标 Codex、Claude Code 和 OpenCode，但核心目标不是成为它们的宿主或插件。若将 Agent loop、信息视图、权限和历史交给外部工具，Owner 无法获得统一、可修改、可追溯的控制面。

## Decision

`lens-core` 自己实现 Agent loop、History/Window/Effective Context、Plan、权限、Capability、Skill、subagent、Compression、事件和历史。Provider 只负责 LLM 调用、流式输出、能力声明和错误归一化。

## Consequences

Lens 可以统一提供用户控制和事件模型，但需要自行承担跨 provider、runtime、平台和工具执行的复杂度。外部 Agent harness 只能作为参考，不是运行时依赖。

## Revisit triggers

只有当核心控制能力被明确拆成独立、可验证且不损害用户控制的服务时才重访。
