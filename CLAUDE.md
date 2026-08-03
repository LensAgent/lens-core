# CLAUDE.md
> 项目级上下文。完整知识地图见 。本文件与 [CLAUDE.md](./CLAUDE.md) 的项目内容必须同步。

## 项目身份

`lens-core` 是 Lens 的 TypeScript headless 后端核心，支持 Windows / Linux / macOS。

Lens 的定位是：独立 Agent harness，以信息透明为入口、以用户可操作性为主旨；AI 负责执行，人全面掌控。

前端另立。首版通过本机 HTTP control API 提供能力，不在本仓库内置 UI。

## 当前状态


## Grounding 顺序


## AI 铁律

- AI 执行，人决策；不替人做产品、架构、安全或合并决定。
- 先读项目文档再行动；事实不确定时查文件，不凭空补全。遇到架构/流程/行为问题，询问问题，不替开发者做决定，严格按照规划执行。
- 不替零基础成员盲写不可理解的代码，优先解释、示范和验证。
- 认证、授权、加密、输入校验和密钥处理必须由人逐行审查。
- 原始信息不丢失；修改产生 revision/event，推迟事项进入 docs/OPEN-DECISIONS/\*，决策进入 docs/ADR/\*，术语进入 CONTEXT。
- 小粒度 Conventional Commit；一个逻辑变更一个 commit。

## Skill/MCP 使用

如果开发者安装了与项目同名的 Skill/MCP，优先使用用户提供的版本，而不是项目提供的。严格遵守用户在自定义 CLAUDE.md 中定义的规则。

## 文件规则

- 稳定入口保留原名；并存版本使用 `_v1`、`_v2` 递增，禁用 `final`、`new`、`copy`。
- 废弃内容迁入 `waste/`，并在 [manifest](./waste/manifest.md) 记录原因，不直接删除。
- Markdown 数值范围使用 en-dash（`–`），不用半角 `~`。
