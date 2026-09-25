# 分支关系与 frontend-test 独有功能

日期：2026-09-25。状态：Git 与源码静态核查快照；不是已合并记录或运行验收报告。

范围：仅 `LensAgent/lens-core`。核查时本地 9 个分支与新建 GitHub 私有仓库的同名分支 SHA 一致。备份中的额外提交不属于当前 GitHub 分支。

## 当前分支关系

实线箭头表示左侧提交是右侧提交的祖先，中间可能省略大量提交和合并；不是完整逐提交图，也不表示分支创建顺序。虚线只表示改动等价或备份中的延续，不能据此认定当前分支已合并。

```mermaid
flowchart TD
    R["共同历史 4b3fac3"]
    H["u/hylfrd · bbc3c21"]
    V["codex/vision-canonical-source · 4147804"]
    M["u/miao · 0ed16f7"]
    MAIN["main · fa9dcc4"]
    BACK["codex/backup-dev-before-rebase-20260830 · 1fe71fa"]
    K["共同基点 cd11faa"]
    J["共同基点 d9c04dc"]
    DOC["docs/docs-clean-refactor-rebuild · 95a1197"]
    DEV["dev · f64a928"]
    OPT["codex/optimize-context-management · a688e8c"]
    FRONT["feat/frontend-test · 910f0d3"]
    SAVED["仅备份：额外 4 个提交，终点 1876d08"]
    R --> H
    H --> V
    V --> M
    M --> MAIN
    M --> BACK
    R --> FRONT
    K --> FRONT
    K --> DOC
    J --> FRONT
    J --> DOC
    H --> DOC
    DOC -->|再有 10 个提交| DEV
    DOC -->|再有 21 个提交| OPT
    FRONT -.->|多数早期补丁有对应版本，非完整合并| DOC
    FRONT -.->|备份中可快进，当前远端未发布| SAVED
    classDef saved fill:#fff3cd,stroke:#b7791f,color:#222;
    class SAVED saved;
```

关键解释：

- `dev` 与 `codex/optimize-context-management` 的共同祖先是 `95a1197`；两者互不完整包含，独有提交数分别为 10、21。
- `main` 和历史备份分支均包含 `u/miao`，但互不完整包含。两者更近的共同祖先为 `ed82917`，图中省略。
- `main` 与 `dev` 的共同祖先为 `0c69b5f`，图中省略。不能把图中的不同路径理解为历史之间再无合并。
- 当前 `feat/frontend-test` 与 `dev` 存在三个最佳共同祖先：`cd11faa`、`4b3fac3`、`d9c04dc`。这是带有多次合并的历史，不能用单一分叉点表示；必须用 `git merge-base --all` 检查。图中列出这些共同基点，但仍省略了中间合并。历史清理及不同历史版本使一部分内容相同的提交拥有不同 SHA。
- 后面三个分支各有 79 个与 frontend-test 对应的等价补丁。另外 7 个不等价补丁存在同主题的历史版本，比较对应提交树时，`src/`、`config/`、`proto/` 无差异；不能将它们全部当作缺失功能。
- 上述结果不意味着 frontend-test 已被完全包含：`910f0d3` 中仍有两项独有配置修复，备份中的 4 个后续提交也没有进入其他当前分支。

## 分支基线

| 分支 | 核查时提交 SHA |
| --- | --- |
| `codex/backup-dev-before-rebase-20260830` | `1fe71faac44f430dc692e00bcec205b54f2d210a` |
| `codex/optimize-context-management` | `a688e8ccfaca701baf94f5f26a7eebf88d930b90` |
| `codex/vision-canonical-source` | `4147804abc5fb256eea037d4be93c9bed63a97d2` |
| `dev` | `f64a9283bd055fd29e1b1f03a464143cca19fe2e` |
| `docs/docs-clean-refactor-rebuild` | `95a11972598e056242a9592feeaa4f1ff5100c0b` |
| `feat/frontend-test` | `910f0d330c4c64829261550abaa2bea5e2ea8cc2` |
| `main` | `fa9dcc41a2071cedeb22b32fe1ee82801c3776d8` |
| `u/hylfrd` | `bbc3c21e30d6c3cac906bce7623878881ac4ea54` |
| `u/miao` | `0ed16f7690826ea430e2f1f4523fcd550537b30d` |

## 当前 frontend-test 已有的独有功能

比较目标为 `dev`、`codex/optimize-context-management`、`docs/docs-clean-refactor-rebuild`。以下两项位于当前已发布的 `910f0d3`，不需要恢复备份才能取得。

### 1. 配置保存时限制文件权限

证据：`910f0d3:src/config/runtime.ts`，`CONFIG_FILE_MODE` 和配置保存逻辑。

- 临时配置文件以 `mode: 0o600` 写入。
- 在原子重命名之前调用 `chmod`，显式设置权限。
- 目的是在保存含凭据的配置时保持受限权限，而不是依赖进程的默认 umask。
- 三个比较分支仍使用普通 `writeFile(..., 'utf8')`，没有这组改动。

限制：这是源码实现事实；本次没有验证各操作系统的实际文件权限效果，尤其不能将 POSIX mode 等同于 Windows ACL 隔离。

### 2. 恢复 Provider headers 的脱敏占位符

证据：`910f0d3:src/config/runtime.ts`，`restoreSecrets`、`restoreHeaders`。

- 配置读出时，敏感值可能表现为脱敏占位符。客户端不修改这些字段而原样保存时，应恢复原来的秘密值。
- 此提交补上 `providers.<id>.options.headers` 的恢复处理，避免将占位符保存为真实请求头值。
- 提取共用的 `restoreHeaders`，供 Provider headers 与 MCP headers 使用；MCP headers 原先已有恢复逻辑，不应将其全部算作新增能力。
- 三个比较分支没有 Provider headers 的这段恢复处理。

同一提交还修改了 `proto/executor.proto`，加入 `Identity` / `Shutdown` RPC 及消息。但这部分已经在三个比较分支中，因此不列为独有功能。

## 仅备份中保留的 4 个后续提交

这部分曾存在于删除旧仓库前的已清理远端分支，但不在当前已发布的 frontend-test 中。不能将其写成当前线上分支已具有的功能。

```mermaid
flowchart LR
    A["910f0d3<br/>当前本地及 GitHub"] --> B["a885788<br/>Agent 指引及提醒"]
    B --> C["d17b33a<br/>计划读取及校验"]
    C --> D["b40b44a<br/>提示词文件"]
    D --> E["1876d08<br/>权限预设校验"]
```

此图是备份中的真实祖先链；B 至 E 当前仅由本地备份保留。合计 12 个文件，新增 437 行、删除 27 行。Git 祖先检查及补丁等价检查均未发现这 4 个提交已进入当前其他分支；三个主要比较分支的对应源码也缺少下述实现。

| 提交 | 功能及源码证据 | 边界与注意事项 |
| --- | --- | --- |
| `a8857881a9d7aa4ed7f71809ad2e791bf0e3ae75` | `src/runtime/agent-prompt.ts` 提供完整默认 Agent 指引；`profile.ts` 使用 `lens-agent-v2` 提示词；`agent.ts` 增加计划维护提醒 | 从运行第 4 步开始检查未建立计划的情况；计划超过规定步数未更新时再次提醒。提醒只附加到模型请求，不写入持久化 Context。当前通过模型输出的工具名称记录计划更新，不能将其表述成已经核实工具成功执行。 |
| `d17b33adbc6d6bf88964e8c3830b4fcf369a17d7` | `src/http/server.ts` 增加 `GET /api/v1/agents/:agent_id/plan`；`kernel-capabilities.ts` 校验计划项；`store.ts` 修正计划事件归属和读取路由 | 计划项必须包含 `step`、`status`，状态限定为 pending/in_progress/completed，最多 100 项；无计划返回空列表。源码没有强制“恰好一个 in_progress”。 |
| `b40b44a64f5f6e6a3720e0b01c175513327bbcde` | `src/config/schema.ts`、`runtime.ts` 支持 `systemPrompt.path`，读取文件并计入配置摘要 | `content` 与 `path` 二选一；路径相对安装根目录；拒绝空文件和不可读文件。与配置同目录的文件支持监听更新，子目录文件需再次触发配置加载才能读取变化。 |
| `1876d08532c34377240adfd42b52f80dfc17a935` | `src/runtime/policy.ts` 增加 `assertPolicyPresets`，`src/core/host.ts` 在启动时调用；修正 `config/lens.example.jsonc` | 对已知 Capability，预设权限低于所需 effect 时拒绝启动；未知 ID 跳过。示例中 Read 的 git_run 改为 ask；Write 的 git_run、terminal_command_run 改为 auto_approve。这是权限行为变化，集成时需单独审查。 |

## 后续集成建议（尚未执行）

1. 若目的是完整保留旧 frontend-test，可以从已清理备份恢复分支至 `1876d08`。当前 tip 是其直接祖先，能够快进，不需要强推或重新制造提交。
2. 若目的是补全当前开发分支，应选择缺失功能进行集成，尤其避免重复引入已有的 Executor 协议修改。
3. 不能因为上述 4 个提交曾存在，就推定已经通过当前分支的构建或运行验证。本次未运行构建和功能测试。
4. 实施时重点验证配置脱敏往返、文件权限、计划 API/事件、提示词加载与监听、权限预设启动错误。构建成功后按仓库规则执行覆盖工作树的 BetterLeaks 检查。

## 复核方法

以下命令为只读检查；备份 tip 必须仍存在于本地对象库或隔离备份中。

```powershell
git ls-remote --heads origin
git merge-base dev codex/optimize-context-management
git merge-base --all dev feat/frontend-test
git rev-list --left-right --count dev...codex/optimize-context-management
git cherry dev feat/frontend-test
git diff feat/frontend-test dev -- src/config/runtime.ts
git merge-base --is-ancestor 910f0d3 1876d08
git rev-list --left-right --count 910f0d3...1876d08
git diff --stat 910f0d3 1876d08
```

本快照中的分支关系随新提交而变化。`git cherry` 证明的是补丁等价性，不等同于完整功能等价或运行正确性；源码差异应与提交拓扑一起判断。
