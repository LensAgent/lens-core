# lens-core

`lens-core` 是 LensAgent 的后端 Core / Harness 仓库。当前实际行为以源码、Schema、配置、脚本、测试和可复核运行结果为准。

## 仓库与运行

仓库根目录本身就是可安装、构建和运行的 Node.js 项目。文件、终端、Git 和搜索能力由独立仓库 `lens-remote-executor` 提供；本仓库通过 gRPC 与其通信。两侧各自维护一份 `proto/executor.proto`，修改 RPC 契约时需要同步。

要求 Node.js 24 或更高版本。

```bash
pnpm install
pnpm run typecheck
pnpm run lint
pnpm run build
pnpm run secret-scan
pnpm run dev
```

默认配置模板位于 `config/lens.example.jsonc`。本地运行时复制为 `config/lens.jsonc`。配置与 `config/pair.json` 的相对路径均以进程 `cwd` 为根。

已安装包的入口与构建产物入口：

```bash
lens-core
node dist/entry/node.js
```

Executor 需要独立启动；`pnpm run dev` 不会自动启动它。

## 文档

2026-09-19 之前的架构设计、Context、计划、研究、审查、日期快照及相关生成物已归档到 `waste/2026-09-19/`，不再作为当前规范。

当前保留：

- [AGENTS.md](./AGENTS.md) — 仓库级工程与 Agent 工作规则。
- [CLAUDE.md](./CLAUDE.md) — Claude Code 的最小入口。
- [CONTEXT.md](./CONTEXT.md) — 当前术语、事实边界与工程共享语境。
- [docs/2026-09-19/current-system-architecture.md](./docs/2026-09-19/current-system-architecture.md) — 基于当前源码与 CodeGraph 重建的系统架构快照。
- [docs/DOCUMENT-LIFECYCLE.md](./docs/DOCUMENT-LIFECYCLE.md) — 文档治理与归档规则。
- [waste/manifest.md](./waste/manifest.md) — 历史归档清单。

不要根据 `waste/` 中的历史资料推断当前行为；需要确认时直接检查当前代码和可执行证据。

## 许可证

本项目使用 [MIT License](./LICENSE)。
