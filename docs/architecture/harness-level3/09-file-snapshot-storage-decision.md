<!-- Hallmark · pre-emit critique: P5 H5 E5 S5 R4 V4 -->

# 09 文件变更记录与 Revert 的存储决策

状态：设计参考和决策记录，不是当前执行基线。实际执行行为以项目源码（`src/runtime/textdiff.ts`、`src/runtime/artifacts.ts`、`src/runtime/calls.ts`、`src/adapters/revert.ts`、`src/store/schema.ts` 的 `call_file_snapshots` 表）为准。

本册记录两个决策：(1) `write_file`/`edit_file` 的文件变更记录（用于 `revert_call` Capability）为什么采用"应用层 Artifact + diff + gzip"，而不是常见的"影子 git 仓库"或"提交到用户真实仓库"；(2) 为什么 `terminal_command_run`/`git_run` 不记录、不可 revert。这是一次方案比较和取舍记录，不是通用最佳实践声明——结论强绑定 lens-core/lens-remote-executor 当前的进程拓扑。与代码冲突时以代码为根。

## 1. 范围：只记录 write_file/edit_file

`revert_call` 只能还原 `write_file`/`edit_file` 造成的变更。`terminal_command_run`/`git_run` **不记录、不可 revert**，这是明确的产品范围决策，不是技术上做不到：

- `write_file`/`edit_file` 的目标路径是请求参数的一部分，Executor 可以精确读到修改前的内容（`src/filesystem.ts` 的 `write`/`edit`），记录成本是固定的、可预测的。
- `terminal_command_run`/`git_run` 执行的是任意命令，可以触达调用方从未声明过的任意路径（见根 `README.md`/`AGENTS.md` 关于 Executor 不提供 OS 级沙箱的说明）。要发现"这次命令改了什么"，唯一可靠的办法是在命令执行前后对整个 Workspace 根目录做一次文件树快照并比较差异——这个方案曾经实现过（Executor 侧 `snapshotTree`/`diffSnapshots`，Core 侧把 `changed_files` 转成 patch），但每次终端/Git 调用都要多付出两次全树扫描的时间和内存成本，且成本随 Workspace 大小增长、与"这次命令到底改了几个文件"无关。在明确只需要覆盖 `write_file`/`edit_file` 之后，这部分实现已被移除。

## 2. write_file/edit_file 记录方式：考虑过的方案

| 方案 | 例子 | 优点 | 缺点 |
|---|---|---|---|
| 提交到用户真实 git 仓库 | Aider | 复用 git 的 diff/delta/压缩；`git log`/`diff`/`revert` 直接可用 | 污染用户真实历史；要求 Workspace 必须是 git 仓库；必须处理用户自己未提交的改动 |
| 影子 git 仓库（隐藏的独立 `.git`） | 据了解可能是 Claude Code 的机制（未在当前环境验证，置信度中等） | 同样获得 git 的内容寻址/delta 压缩，但不影响用户真实历史；不要求 Workspace 本身是 git 仓库 | 需要额外维护一份隐藏仓库状态（创建、GC）；必须避免与 Workspace 自身的 git 语义（nested repo、submodule、`.gitignore`）冲突 |
| 应用层 Artifact + diff（当前实现） | 本仓库 | 直接复用已有的 SQLite Store/Artifact 基础设施；Revert 粒度精确对应 Call；不需要 `git` 二进制或仓库初始化 | diff/去重/压缩是自行实现的，不如 git 对象模型久经考验；目前只处理 UTF-8 文本 |

## 3. 为什么前两种方案不适合当前架构

Core 和 Executor 是完全独立的两个仓库/进程，可能运行在不同机器上，只通过 gRPC 端口通信（见根 `README.md`、`AGENTS.md`）。这个约束——多数同类工具比较时都不需要面对，因为它们通常是单进程、直接持有文件系统访问权限——决定了前两种方案的落地成本：

1. **文件真正所在的位置是 Executor，不是 Core。** 影子仓库或真实仓库提交都必须发生在 Executor 一侧。但 Revert 的决策逻辑（还原哪些 Call、按什么顺序应用，见 `src/adapters/revert.ts`）依赖 Store 里的 Call 历史，天然属于 Core。这意味着 Core 需要改成记录 git commit SHA 而不是 Artifact ID，且必须新增一批把 git 操作包成 gRPC 的 Executor RPC（`CommitSnapshot`、`CheckoutRef` 之类）——本质上是在 git 原语之上重新发明一遍"提交/还原"，并不比在 Artifact 表之上做同样的事更简单。
2. **`git` 会从"Agent 可选调用的工具"变成"Executor 自身的硬依赖"。** 目前 Executor 只有在 Agent 主动调用 `git_run` 时才需要 PATH 上有 `git`；这是 Agent 的选择，不是 Executor 运行的前提。如果 Executor 自己的变更记录机制也依赖 `git`，独立部署 `lens-remote-executor` 就不再是"`pnpm install && pnpm run build && pnpm run start` 就够了"，尤其是 Windows 上 `git` 并不默认存在。
3. **Executor 会从无状态变成有状态。** Executor 目前不持有任何跨请求状态（没有 SQLite，没有会话），这是刻意设计（见 [01 技术栈与模块](./01-stack-and-module-map.md)）。维护影子仓库需要 Executor 记住"哪个 Workspace 根对应哪个仓库"，并处理仓库的创建、GC、并发访问——这些都是新的生命周期管理责任，且要在同一个 Executor 实例服务多个 Project/Task 的多个 Workspace 根时正确隔离。
4. **提交到用户真实仓库尤其不适合本系统。** Capability 调用经常触达不属于任何 git 仓库的路径（任意 Workspace 根、`full_access` 越出 Workspace 边界），且 Agent 自己可以调用 `git_run`——如果 Executor 在 Agent 自己管理 git 状态的同时偷偷 auto-commit，两者交错会产生难以理解的历史（例如 Agent 正在 rebase 时被打断）。

## 4. 决策

保留当前实现：`lens-remote-executor` 侧在 `write_file`/`edit_file` 时读取旧内容（`src/filesystem.ts` 的 `write`/`edit`），把 before/after 全量内容通过 gRPC 响应交给 Core；本仓库（Core）侧把 before/after 内容转成 patch（`src/runtime/textdiff.ts`，纯 LCS 行级 diff，无外部依赖），经 gzip 后存进已有的 Artifact 内容寻址存储（`src/runtime/artifacts.ts`），并通过独立的 `call_file_snapshots` 表（`src/store/schema.ts`）——而不是 `result_artifacts`——把它们和产生变更的 Call 关联起来，确保这些数据永远不进入模型可见的 Result 或计入 Capability 的 `outputLimitBytes`。`terminal_command_run`/`git_run` 完全不参与这套机制（见第 1 节）。

这个方案的核心优势是"零新增运行时依赖"：不需要 `git` 二进制、不需要 Executor 持有状态、不需要 Workspace 是一个仓库，且和现有的 Call/Result/Artifact 数据模型（见 [05 调用、执行和 Result](./05-invocation-execution-result.md)）自然契合，Revert 粒度精确到 Call。`revert_call` 本身是 `src/adapters/revert.ts` 注册的 Capability，目前未在 05 分册中单独说明，属于已知的文档差距。

## 5. 已知差距与缓解

`src/runtime/textdiff.ts` 只按 UTF-8 文本处理内容；真正的二进制文件会被静默地按文本方式 diff，可能产生损坏的还原结果——这是继承自 `read_file`/`write_file` 一直以来"把一切当文本"的既有限制，不是这次新引入的问题，但 diff 化之后风险从"覆盖写入整份内容"变成了"用文本 patch 重建内容"，出错的后果更隐蔽。

这是选择 git 对象模型能天然避免、而当前方案不能的唯一实质差距。缓解方式不需要引入 git：在 `createReversePatch`/`applyReversePatch` 之前检测内容是否为合法 UTF-8（`TextDecoder(..., { fatal: true })`），非文本内容直接退回全量内容存储——复用 `textdiff.ts` 里已经存在的"超过 LCS 表容量上限时退回全量存储"（`maxLcsCells`）的同一种兜底模式，而不需要为此重新引入 git。目前尚未实现，留作后续改动。
