<!-- Hallmark · pre-emit critique: P5 H5 E5 S5 R4 V4 -->

# 09 文件变更记录与 Revert 的存储决策

状态：设计参考和决策记录，不是执行基线。**第 1-6 节记录的决策尚未实现。** 当前代码仍然是第 7 节的旧方案（Core 侧 Artifact + patch + gzip），实际执行行为以源码为准（`src/runtime/textdiff.ts`、`src/runtime/artifacts.ts`、`src/runtime/calls.ts`、`src/adapters/executor.ts`、`src/adapters/revert.ts`、`src/store/store.ts` 的 `completeCall`、`src/store/schema.ts` 的 `call_file_snapshots`）。落地需要同时改本仓库和 `lens-remote-executor`，见第 6.5 节。

决策摘要：**文件历史归持有文件系统的那一侧。** Core 继续持有调用语义——`call_id`、Agent/Task、Policy、"要 revert 哪个 Call"；文件的修改前后字节、内容哈希、存在性、修改顺序和 revert 数据全部由 Executor 持久化，存储形态是一个位于 Workspace 之外、由 Executor 独占的 Git 内容存储。这个方案称为 **Executor-local Git-backed File History**，而不是"shadow git workspace"：Git 在这里承担 CAS 和快照存储，不承担用户源码的版本管理。

本册记录两个决策：(1) `write_file`/`edit_file` 的文件变更记录（用于 `revert_call` Capability）为什么下沉到 Executor 并采用 Git-backed 存储，而不是留在 Core、也不是提交到用户真实仓库；(2) 为什么 `terminal_command_run`/`git_run` 不记录、不可 revert。这是一次方案比较和取舍记录，不是通用最佳实践声明——结论强绑定 lens-core/lens-remote-executor 当前的进程拓扑。与代码冲突时以代码为根。

## 1. 范围：只记录 write_file/edit_file

`revert_call` 只能还原 `write_file`/`edit_file` 造成的变更。`terminal_command_run`/`git_run` **不记录、不可 revert**，这是明确的产品范围决策，不是技术上做不到：

- `write_file`/`edit_file` 的目标路径是请求参数的一部分，Executor 可以精确读到修改前的内容（`src/filesystem.ts` 的 `write`/`edit`），记录成本是固定的、可预测的。
- `terminal_command_run`/`git_run` 执行的是任意命令，可以触达调用方从未声明过的任意路径（Executor 不提供 OS 级沙箱，见 [01 技术栈与模块](./01-stack-and-module-map.md) 和 [05 调用、执行和 Result](./05-invocation-execution-result.md)）。要发现"这次命令改了什么"，唯一可靠的办法是在命令执行前后对整个 Workspace 根目录做一次文件树快照并比较差异——这个方案曾经实现过（Executor 侧 `snapshotTree`/`diffSnapshots`，Core 侧把 `changed_files` 转成 patch），但每次终端/Git 调用都要多付出两次全树扫描的时间和内存成本，且成本随 Workspace 大小增长、与"这次命令到底改了几个文件"无关。在明确只需要覆盖 `write_file`/`edit_file` 之后，这部分实现已被移除。

**接受 Git 依赖不改变这个范围。** 让 Executor 可以依赖 `git`，并不等于任意 shell 命令突然变得可低成本可靠 revert：要知道任意命令碰过哪些文件，仍然需要工作树扫描或更强的 OS sandbox/file tracing。第一阶段仍然是"`write_file`/`edit_file` 强保证、Executor 持久化、可 revert；`terminal_command_run`/`git_run` 不承诺 snapshot/revert"。

除此之外，本册新增一条范围决策：**所有 file-history state 归 Executor**。Core 不再保存修改前后内容、内容哈希或 patch。

## 2. write_file/edit_file 记录方式：考虑过的方案

| 方案 | 例子 | 优点 | 缺点 |
|---|---|---|---|
| Core 侧应用层 Artifact + diff（**旧方案**，见第 7 节） | 本仓库当前代码 | 复用已有的 SQLite Store/Artifact 基础设施；不需要 `git` 二进制；Executor 保持无状态 | "修改后"内容由 Core 推算而不是观测；patch 按位置盲应用、无内容校验；修改前内容全量过 gRPC；只处理 UTF-8 文本 |
| 提交到用户真实 git 仓库 | Aider | 复用 git 的 diff/delta/压缩和还原前校验；`git log`/`diff`/`revert` 直接可用 | 污染用户真实历史；要求 Workspace 必须是 git 仓库；必须处理用户自己未提交的改动 |
| Workspace 内的影子 git 仓库（隐藏的 `.git`） | 据了解可能是 Claude Code 的机制（未在当前环境验证，置信度中等） | 获得 git 的内容寻址/delta 压缩和还原前校验，不影响用户真实历史 | 隐藏仓库位于 Workspace 内部，必须避免与 Workspace 自身的 git 语义（nested repo、submodule、`.gitignore`）冲突 |
| **Executor-local Git-backed File History（本册决策）** | 本册第 4 节 | after 是 Executor 实际写盘的字节，不是推算值；按 OID 强校验后才还原；修改前内容不过 gRPC；按字节存储，快照层不受 UTF-8 约束；Git 负责 pack/delta/gc 和对象完整性；完全不碰用户的 `.git` | Executor 从无状态变成有状态；`git` 从"Agent 可选调用的工具"变成 Executor 的部署前置条件；需要一次两侧协调的契约改动 |

## 3. 边界：为什么文件历史属于 Executor

Core 和 Executor 是完全独立的两个仓库/进程，可能运行在不同机器上，只通过 gRPC 端口通信（见根 `README.md`、`AGENTS.md`）。旧方案从这个约束推出"历史必须留在 Core"，理由是 Executor 应当无状态、不应引入 `git` 硬依赖。这两条前提现在被明确放弃，于是同一个约束推出相反的结论：

1. **文件真正所在的位置是 Executor。** 修改前后的字节、它们的哈希、写入是否真的落盘，只有 Executor 能观测到。旧方案让这些事实穿过 gRPC 回到 Core 保存，代价是 Core 必须**推算**它没有观测到的那一半（见第 7.2 节），而这是旧方案自己认定最脆弱的一环。让记录留在观测点，这个问题从根上消失，而不是靠事后校验去发现 Core 猜错。
2. **revert 不再"天然属于 Core"。** 旧方案的理由是 revert 决策依赖 Store 里的 Call 历史。这只对"选哪个 Call"成立。拆开看：Core 负责选择 Call、检查 Policy、决定顺序语义；Executor 负责存储历史、preflight 校验、执行文件级还原。按这条边界，Core 需要的只是一个 `call_id`，不需要知道 OID、patch 或字节。
3. **被接受的代价一：Executor 有持久状态。** Executor 需要记住"哪个 Workspace 对应哪份历史"，并处理创建、GC、并发访问。这带来新的生命周期责任（第 6 节），但同时换来一个 remote executor 本来就需要的能力：按 `call_id` 的 executor-side 幂等（第 6.2 节）。"有状态"从旧方案里的缺点变成可靠性能力。
4. **被接受的代价二：`git` 成为 Executor 的部署前置条件。** 目前 Executor 只在 Agent 主动调用 `git_run` 时才需要 PATH 上有 `git`。历史机制依赖 `git` 之后，独立部署 `lens-remote-executor` 不再只是 `pnpm install && pnpm run build && pnpm run start`，Windows 上尤其需要额外安装。这必须写进 Executor 的部署要求，并明确最低版本。第 8 节第 1 条记录了这笔账到底买到了什么、以及不付这笔账的替代形态。
5. **不污染用户真实仓库这一条继续保留，并且正是"独立 bare 仓库"的理由。** Capability 调用经常触达不属于任何 git 仓库的路径（任意 Workspace 根、`full_access` 越出 Workspace 边界），且 Agent 自己可以调用 `git_run`——如果 Executor 在 Agent 自己管理 git 状态的同时偷偷 auto-commit，两者交错会产生难以理解的历史（例如 Agent 正在 rebase 时被打断）。因此历史仓库既不能是用户的仓库，也不应该是 Workspace 内部的隐藏 `.git`：它放在 Workspace 之外，由 Executor 独占。

事实来源边界因此变成：**Call 语义的事实来源是 Core 的 SQLite；文件事实与文件历史的事实来源是 Executor。** 这不违反"SQLite 已提交状态是事实来源"——文件字节从来不在 SQLite 里，变的只是"记录"跟着"事实"走。如果这条边界被批准，需要同步写进根 `AGENTS.md` 和 [01 技术栈与模块](./01-stack-and-module-map.md)（当前两处都没有关于 Executor 状态的表述，旧方案第 3 节曾引用 01 作为"Executor 刻意无状态"的依据，属于失效引用）。

## 4. 决策：Executor-local Git-backed File History

### 4.1 拓扑

```
Core
  │  write_file(call_id, workspace_id, ...)
  ▼
Executor
  ├─ Workspace           实际文件
  └─ Executor State      Workspace 之外，Executor 独占
       ├─ history.sqlite  change record 元数据
       └─ history.git     bare 仓库，before/after blob
```

建议布局，具体路径由 Executor 配置决定：

```
executor-state/
└─ workspaces/
   └─ <workspace-id>/
      ├─ history.git/
      └─ history.sqlite
```

Workspace 只支持 `write_file`/`edit_file` 的 revert，**不需要对整个 Workspace 做 Git snapshot**：Executor 确切知道哪个路径被修改，只存被修改文件的 before/after blob。

### 4.2 一次 write/edit 的流程

```
读取精确的 before 字节  ──►  before blob（OID）
计算精确的 after 字节   ──►  after blob（OID）
        │
        ▼
写入 PREPARED change record
        │
        ▼
原子文件写入（临时文件 + rename）
        │
        ▼
标记 COMMITTED
```

关键变化：**after 不再由 Core 推算，而是 Executor 自己产生并实际写盘的那份字节。** 校验 Core 是否猜对的问题不存在，因为 Core 不再猜。

### 4.3 change record

按 `(workspace_id, call_id, ordinal)` 定位，一个 `call_id` 对应一个 change group（当前一个 Call 只改一个路径，但结构不假设这一点）：

| 字段 | 说明 |
|---|---|
| `workspace_id` | Core 的 Workspace 标识，见第 6.4 节 |
| `call_id` | Core 的 Call 标识，也是幂等键的一部分 |
| `ordinal` | change group 内的顺序 |
| `sequence` | 每个 Workspace 持久化单调递增，revert 按它的逆序应用 |
| `absolute_path` / `root_path` | 解析后的绝对路径，以及它是在哪个 Workspace 根下解析出来的。多根 Workspace 下单独存相对路径不足以重新定位 |
| `existed_before` | `before_oid IS NULL` 与之等价，两者都保留是为了让记录可独立解读 |
| `before_oid` | Call 之前的内容；文件当时不存在则为 NULL |
| `after_oid` | Call 之后的内容；Call 之后文件不存在则为 NULL（例如 revert 删除了一个被创建的文件） |
| `status` | `PREPARED` / `COMMITTED` / `ABORTED` / `UNKNOWN`，见第 6.1 节 |
| `request_digest` | 幂等判定用，见第 6.2 节 |
| `created_at` | |

### 4.4 Git 具体怎么用

Git 在这里首先是 CAS 和快照存储，不是用户源码的版本管理。因此：

- **只写 blob 是不够的。** `git hash-object -w` 写出的 loose object 如果没有任何 ref 可达，会被 `git gc` prune（loose object 默认 `gc.pruneExpire` 两周，`--prune=now` 立即）。把 OID 存进 SQLite 然后跑 `git gc` 会丢数据。
- **每条有效 change record 最终对应一个可达对象图。** 概念上：

  ```
  refs/lens/calls/<call-id>
            │
          commit
            │
           tree
         /      \
     before     after
  ```

  真实实现可以是一个 manifest + 多文件 blobs。选择"每个 Call 一个 ref"而不是"每个 Workspace 一条 commit 链"，是因为保留期管理变成删一个 ref：链式结构要删中间的历史必须重写链。代价是 ref 数量随 Call 增长，用 `git pack-refs --all` 收敛。
- **关掉自动 gc**（`gc.auto=0`），由 Executor 在自己的维护时机跑 `git gc`，避免长驻进程里出现无法预期的并发 repack。
- **对象格式可以直接用 SHA-256**（`git init --object-format=sha256`）。这个仓库不与任何外部仓库互操作，没有 SHA-1 生态兼容负担，而 OID 在这里被当作完整性校验用，不只是名字。

## 5. 这解决了旧方案的哪些问题

对照第 7 节列出的旧方案缺陷：

| 旧缺陷 | 新方案 |
|---|---|
| 7.1 patch 无内容校验，行数碰巧一致就可能静默写错 | revert 前 preflight 比对"当前内容 OID == 记录的 `after_oid`"，不等则默认拒绝（第 6.3 节）。不再有盲应用 |
| 7.2 "after" 是 Core 的推算 | 根除：after 由 Executor 产生并写盘，Core 不参与 |
| 7.3 `previous_content` 全量过 gRPC，超过 4 MiB 时改动生效但快照丢失 | 根除：修改前内容不再回传 Core |
| 7.4 只处理 UTF-8 文本，二进制文件被按文本 diff | 快照层按字节存 blob，不做文本 diff。残余限制只剩 `write_file` 的新内容仍然是 proto `string`（必须是合法 UTF-8）；Call 之前就已存在的非 UTF-8 字节现在能被精确保留和还原 |
| 7.5 revert 自身不进入变更记录，无法 undo revert | revert 也是一次 Executor mutation，用它自己的 `call_id` 记录，因此可以 revert 一个 revert |
| 7.6 revert 顺序依赖 `created_at` + `call_ordinal` 的猜测 | Executor 为每个 Workspace 分配持久化单调 `sequence`，按逆序还原。Core 侧的 `call_ordinal` tiebreak 在这套机制落地后失去作用 |

## 6. 契约与生命周期

### 6.1 崩溃一致性

`PREPARED` → 原子写入 → `COMMITTED` 是写前意图记录：崩溃后一定能看到"有一次写入正在进行"。更重要的是**恢复是可判定的**，因为两个 OID 都已经记下来了。对每条 `PREPARED` 记录，Executor 哈希当前文件内容：

- 等于 `after_oid` → 写入已落盘，置 `COMMITTED`。
- 等于 `before_oid`（或文件不存在且 `existed_before` 为假）→ 写入没有发生，置 `ABORTED`。
- 两者都不等 → 置 `UNKNOWN`，该记录默认不可 revert。这与 Core 侧 `calls.outcome_unknown` 是同一类语义，不要自动重试。

原子写入用临时文件 + rename，和 `src/runtime/artifacts.ts` 已有的做法一致。rename 失败（Windows 上目标被其他进程占用是常见原因）的语义是"写入没有发生"，而不是"结果未知"，因为原文件仍然完整。

### 6.2 RPC 重试与幂等

Executor 有了持久状态，就能解决远程 RPC 最讨厌的一类问题：Executor 已经写成功、网络断开、Core 没收到响应、Core 重试。

幂等键是 `workspace_id` + `call_id` + `request_digest`：

- 键完全相同 → 直接返回已完成的结果，不再执行一次 write/edit。
- `call_id` 相同但 `request_digest` 不同 → 必须报错。Core 侧一个 Call 的参数是不可变的，digest 不同意味着 Bug 或伪造，不是合法重试。
- 幂等记录的生命周期跟随 change record，由第 6.3 节的保留策略一起回收。

Core 侧已有面向 HTTP ingress 的重放机制（`src/store/store.ts` 的 `#ingressReplay`）；术语和错误语义应当对齐，不要发明第二套说法。

### 6.3 RPC 形态

mutating RPC 携带稳定标识，并且不再回传文件内容：

- `WriteFileRequest`/`EditFileRequest` 增加 `string call_id` 和 `string workspace_id`。
- `WriteFileResponse`/`EditFileResponse` 删除 `previous_existed` 和 `previous_content`。Core 甚至不需要知道 snapshot 标识：`(workspace_id, call_id)` 就是历史主键。
- 新增 `RevertCall(workspace_id, call_id, bool force)`。Executor 查自己的历史，先对该 Call 的**所有**路径做完整 preflight（`当前内容 OID == after_oid`），全部通过才开始还原；任一不通过返回 `REVERT_CONFLICT` 并且什么都不做。只有显式 `force = true` 才允许覆盖，默认拒绝、不做盲 patch。
- 建议同时新增 `DescribeCallHistory(workspace_id, call_id)`，让 Core 能知道一个 Call 是否可 revert（用于 UI 和 `revert_call` 的可用性），并拿到路径列表以收紧 Resource Claim——当前 `revert_call` 声明 `{ resource: '*', mode: 'write' }`，是因为 Core 无法预知会碰哪些路径。

Core 侧对应改动：`revert_call` 从"读快照、算 patch、写回"变成一次 `RevertCall`；`src/runtime/textdiff.ts`、`call_file_snapshots`、`FileSnapshotOutput` 和快照 Artifact 路径全部退役。`revert_call` 仍然是 Capability，仍然受 Policy 和 `workspace_write` effect 约束，Executor 仍然是唯一的路径校验边界。

两个仓库各自维护一份 `proto/executor.proto`，没有 CI 检测漂移，契约改动必须同时落两侧。

### 6.4 Workspace 标识

历史按 Core 的 `workspace_id` 归档，但 `workspace_id` 是 Core 生成并存在 Core SQLite 里的 UUID，而 Workspace 的路径是可变的（`src/store/store.ts` 的 `#replaceWorkspacePaths`）。两个方向都要有定义：

- Core 库被重建或替换后，同一批物理目录可能拿到新的 `workspace_id`，旧历史成为孤儿。
- 同一个 `workspace_id` 可能被改指到不同的目录。

因此 change record 同时记录解析后的绝对路径和它所属的根（第 4.3 节）。以 `workspace_id` 为主键、把根路径当作校验信息：还原时若目标路径不在当前声明的 Workspace 根之内，按 Executor 既有的 containment 校验拒绝。孤儿历史交给第 6.5 节的保留策略回收。

### 6.5 保留、GC 与迁移

- **谁删。** Core 拥有归档策略（Task 归档、受控清理，见 [06 事务与恢复](./06-transactions-and-recovery.md)），因此删除由 Core 显式驱动，需要一个删除历史的 RPC。Executor 另外独立执行一份体积/时间上限作为兜底，避免 Core 库丢失后历史无上限增长。
- **跨引用检查消失了。** 旧方案需要在物理删除前统计 Artifact 的跨 Task 引用（`src/store/store.ts` 的 `#purgeTaskRows`）。Git 的可达性天然承担这件事：blob 按内容寻址共享，删掉某个 Call 的 ref 不会影响另一个 Call 的可达对象。删 ref 之后 `git gc --prune=now` 即可。
- **迁移。** 已有的 `call_file_snapshots` 行和它们的 patch Artifact 留在 Core，新机制无法读取它们。因为仓库处于 v1 发布前，建议直接声明"迁移之前的 Call 不可 revert"，随 Core 侧退役一并删表，而不是长期维护双读路径。这必须是一个被记录的显式决策，不能默认发生。

## 7. 旧方案与它的已知缺陷（已被取代，仍是当前代码）

以下描述当前仓库实际在跑的机制，保留用于对照和迁移。

Executor 侧在 `write_file`/`edit_file` 时读取旧内容（`src/filesystem.ts` 的 `write`/`edit`），通过 gRPC 响应的 `previous_content` 把**修改前**的全量内容交给 Core；**修改后**的内容不过线，由 Core 自己推算（`src/adapters/executor.ts` 的 `writeResult`/`editResult`）：`write_file` 复用 Core 刚发出的 `content`，`edit_file` 用 `old_string`/`new_string`/`replace_all` 在 `previous_content` 上重放一次替换。Core 把 after→before 转成 patch（`src/runtime/textdiff.ts`：先裁掉共同前后缀，再只对残差做行级 LCS），经 gzip 存进 Artifact 内容寻址存储（`src/runtime/artifacts.ts`）。Artifact 字节在事务外先落盘，快照行由 `completeCall` 在把 Call 置为 `TERMINAL` 的同一个事务里写入（`src/store/store.ts`）；快照行放在独立的 `call_file_snapshots` 表，而不是 `result_artifacts`，确保它们不进入模型可见的 Result、不计入 `outputLimitBytes`。`revert_call`（`src/adapters/revert.ts`）按 `created_at` 降序、再按 `call_ordinal` 降序读取快照，读当前磁盘内容并应用 patch。

已知缺陷，按严重度排列，下文用 7.1-7.6 指代：

1. **patch 没有内容校验。** `applyReversePatch` 的 `keep`/`delete` 按位置计数，patch 里没有 context 行也没有内容哈希，`call_file_snapshots` 也没有记录"应用时文件本来应该是什么"。只有"当前行数 ≠ patch 消耗的行数"才会抛错；文件被改过但行数恰好没变时，patch 照旧在原位置应用，**静默产生错误内容**。`existed_before = 0` 的分支无条件删除路径。
2. **"after" 是 Core 的推算，不是观测。** 两个仓库没有共享代码，也没有检测漂移的 CI。Executor 侧任何规范化——补尾随换行、CRLF 转换、BOM、"首次匹配"定义不同——都会让已经存下的所有 patch 静默失效，且只在用户真的执行 revert 时才暴露。
3. **diff 不降低 wire 成本，且超限时会丢快照。** `previous_content` 全量过线。`src/adapters/executor.ts` 建 gRPC 客户端时没传 channel option，`@grpc/grpc-js` 1.14.4 的 `grpc.max_receive_message_length` 默认 4 MiB。编辑超过 4 MiB 的文件会得到最差组合：改动已生效、响应超限、Call 记成失败、没有任何快照。
4. **二进制/非 UTF-8 内容。** `textdiff.ts` 只按 UTF-8 文本处理；二进制文件被静默按文本 diff。这继承自 `read_file`/`write_file` 一直以来"把一切当文本"的限制，但风险从"覆盖写入整份内容"变成"用文本 patch 重建内容"，后果更隐蔽。
5. **revert 自身不进入变更记录。** `RevertAdapter` 直接调用 `writeFile`/`deleteFile` RPC 且不返回 `fileSnapshots`，所以 revert 不能被 revert。
6. **revert 顺序有残余不确定性。** `created_at` 只有毫秒精度，同一个 ModelAttempt 解析出的 Call 同毫秒是常态，判序主要靠 `call_ordinal`；没有 `call_ordinal` 的 Direct Call 在同一毫秒内相互之间仍无可靠顺序。

第 4 节的方案针对性地消除 1-6（见第 5 节对照表）。曾经考虑过在旧方案内部打补丁——让 Executor 返回 `content_sha256`、Core 校验自己推算的 after、不匹配时退回存整份 before——那只是在尽量修补 Core-side patch 架构，仍然需要两侧协议同步，也仍然留着 4 MiB 和 UTF-8 两个问题。历史既然要下沉 Executor，就没有必要再背这个复杂度，该提案随本次改写作废。

## 8. 开放问题

1. **`git` 依赖到底买到什么。** 需要的能力是内容寻址、压缩、还原前校验、delta/pack 和 GC。前三项 Executor 用 sha256 + zlib 写 loose object 就能自己做（Core 的 `artifacts.ts` 已经是这个形态）；真正难自己实现的是 delta/pack 和成熟的 gc。这笔账应当被明确记下来：付出的是 Windows 上不默认存在的二进制依赖和更重的部署要求，买到的是 pack/delta/gc 和久经考验的对象完整性。如果后来判断这笔账不值，中间形态是用纯 JS 的 git 对象实现（例如 `isomorphic-git`）保留 Git 格式而去掉二进制依赖，代价是 gc/repack 能力弱得多。这个取舍需要一个显式决定，并写进 Executor 的部署要求（含最低 `git` 版本）。
2. **有状态之后的并发模型。** 同一个 Executor 实例可能同时服务多个 Project/Task 的多个 Workspace 根。`history.sqlite` 的写锁、Git ref 更新的 `.lock` 竞争与重试、以及"一个 Executor 是否允许被多个 Core 连接"都需要定义。Core 侧的 Claim/分区只保证同一个 Core 内同路径写入串行，不保证跨 Core。
3. **Executor 状态目录的位置与语义。** `executor-state/` 放在哪、是配置项还是固定跟随进程、被用户删除之后"所有历史失效"是否可接受、是否需要备份指引。
4. **Core 还需要知道多少。** 若不引入 `DescribeCallHistory`，Core 无法判断某个 Call 是否可 revert，`revert_call` 的 Claim 也只能继续是 `*`（全局串行）。这决定了 UI 能展示什么。
5. **迁移的显式决策。** 第 6.5 节建议"迁移前的 Call 不可 revert"，需要确认。
6. **文档同步范围。** 第 3 节末尾的事实来源边界若被批准，需要同步根 `AGENTS.md` 和 [01 技术栈与模块](./01-stack-and-module-map.md)。另外 `call_file_snapshots` 至今未出现在 [03 SQLite 与数据存储](./03-sqlite-schema-and-content-store.md) 的 DDL 清单里，`revert_call` 与 `git_run` 也未出现在 [05 调用、执行和 Result](./05-invocation-execution-result.md) 的 Capability 表里；这些既有文档差距在改造时一并处理。
