# Lens
**lens-core** 是 Lens 的后端核心。它实现 Agent loop、History/Window/Effective Context、Plan、权限、MCP/tool/function、Skill、subagent、Compression、事件和历史 等全部运行工作。前端（webui / tui / gui，含移动端）另立，通过 HTTP使用核心能力。

> ⚠️ **Pre-alpha · 全局设计期。产品模型、设计文档正在编写中，等待三人review。

## 我是……（快速入口）

| 目的 | 从这里开始 |
|---|---|
|xxx|xxx|

## 设计核心

**透明（Transparency）** —— 信息对用户全程可见：AI 用了什么上下文、做了什么操作、产生了什么影响。Lens 让用户看到 History、Window、每次 LLM 实际收到的 Effective Context、Compression、LLM 流、Call/Result、权限判断、Plan、subagent、事件和最终影响。并赋予用户修改能力。

## 产品边界

- 首版是通用 Agent 核心，优先验证 Coding 任务。
- 本地优先、全量开源，许可证为 MIT。
- 后端使用 TypeScript，支持 Windows / Linux / macOS。
- Node 为首等 runtime，Bun 兼容实现。
- core 通过本机 HTTP control API 交付，不在本仓库内置 UI。

## 项目文档

| 类别 | 文档 | 内容 |
|------|------|------|
|xxx|xxx|xxx

## 当前路线

## 当前阶段

## 许可证

MIT。见 [LICENSE](./LICENSE)。
