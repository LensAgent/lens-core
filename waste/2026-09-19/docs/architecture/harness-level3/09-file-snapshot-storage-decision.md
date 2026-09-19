<!-- Hallmark · pre-emit critique: P5 H5 E5 S5 R4 V4 -->

# 09 文件变更记录与 Revert 的存储决策

状态：设计参考和决策记录，不是执行基线。第 1-6 节记录的决策**已经实现**，Core 侧代码在 `src/adapters/executor.ts`、`src/adapters/revert.ts`、`proto/executor.proto`，Executor 侧在 `lens-remote-executor` 的 `src/history.ts`、`src/filesystem.ts`、`src/main.ts`、`proto/executor.proto`。第 7 节的旧方案（Core 侧 Artifact + patch + gzip）已被移除：`src/runtime/textdiff.ts` 删除，`call_file_snapshots` 表删除，`CapabilityOutput.fileSnapshots` 和 `FileSnapshotOutput` 删除。实际执行行为仍以源码为准。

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
3. **被接受的代价一：Executor 有持久状态。** Executor 需要记住"哪个 Workspace 对应哪份历史"，并处理创建、GC、并发访问。这带来新的生命周期责任（第 6 节），但同时让一个 remote executor 本来就需要的能力成为可能：按 `call_id` 的 executor-side 幂等（尚未实现，见第 8 节第 1 条）。"有状态"从旧方案里的缺点变成可靠性能力的前提。
4. **被接受的代价二：`git` 成为 Executor 的部署前置条件。** 目前 Executor 只在 Agent 主动调用 `git_run` 时才需要 PATH 上有 `git`。历史机制依赖 `git` 之后，独立部署 `lens-remote-executor` 不再只是 `pnpm install && pnpm run build && pnpm run start`，Windows 上尤其需要额外安装。这已经写进 Executor 的 README（含 `git` ≥ 2.29 才能启用 SHA-256 对象格式，更低版本回退）。这笔账买到的是内容寻址、压缩、还原前校验、delta/pack 和成熟的 gc；前三项用 sha256 + zlib 自己写 loose object 也能做到，真正难自己实现的是后两项。如果将来判断不值，中间形态是用纯 JS 的 git 对象实现（例如 `isomorphic-git`）保留 Git 格式而去掉二进制依赖，代价是 gc/repack 能力弱得多。
5. **不污染用户真实仓库这一条继续保留，并且正是"独立 bare 仓库"的理由。** Capability 调用经常触达不属于任何 git 仓库的路径（任意 Workspace 根、`full_access` 越出 Workspace 边界），且 Agent 自己可以调用 `git_run`——如果 Executor 在 Agent 自己管理 git 状态的同时偷偷 auto-commit，两者交错会产生难以理解的历史（例如 Agent 正在 rebase 时被打断）。因此历史仓库既不能是用户的仓库，也不应该是 Workspace 内部的隐藏 `.git`：它放在 Workspace 之外，由 Executor 独占。

事实来源边界因此变成：**Call 语义的事实来源是 Core 的 SQLite；文件事实与文件历史的事实来源是 Executor。** 这不违反"SQLite 已提交状态是事实来源"——文件字节从来不在 SQLite 里，变的只是"记录"跟着"事实"走。如果这条边界被批准，需要同步写进根 `AGENTS.md` 和 [01 技术栈与模块](./01-stack-and-module-map.md)（当前两处都没有关于 Executor 状态的表述，旧方案第 3 节曾引用 01 作为"Executor 刻意无状态"的依据，属于失效引用）。

## 4. 决策：Executor-local Git-backed File History

### 4.1 拓扑

```
Core
  │  write_file(workspace_id, call_id, ...)
  ▼
Executor
  ├─ Workspace           实际文件
  └─ Executor State      Workspace 之外，Executor 独占
       ├─ history.git     bare 仓库：before/after blob + change record
       └─ sequence        per-Workspace 单调计数器
```

实际布局，根目录由 `EXECUTOR_STATE_DIR` 决定（默认进程 `cwd()` 下的 `executor-state/`）：

```
executor-state/
├─ executor.lock
└─ workspaces/
   └─ <workspace-id>/
      ├─ history.git/
      └─ sequence
```

`state.json` 给这个状态目录一份稳定身份（`id` + `createdAt`），并通过 `Health` 的 `state_dir`/`state_id`/`state_created_at` 上报。这个目录是文件历史的唯一副本：删掉它会让此前每个 Call 静默变成不可 revert，而没有身份的话，这与"历史被正常回收了"无法区分。地址不变但 `state_id` 变了，就说明存储被替换过。

`executor.lock` 记录持有者 pid：同一个状态目录只允许一个 Executor 进程。两个进程共享一份历史会在没有任何协调的情况下交错 ref 更新和 `sequence`，所以第二个进程直接拒绝启动；pid 已经不存在的残留 lock 会被回收。

**元数据也放在 Git 里，没有 sidecar 数据库。** 早期草案写的是 `history.git` 旁边再放一个 `history.sqlite`，实现时否决了：那需要给 Executor 加 `better-sqlite3`（一个需要编译的 native 模块），而 Executor 的部署承诺是 `pnpm install && pnpm run build && pnpm run start`；更重要的是它会变成两个可以互相不一致的存储。现在 change record 就是 commit tree 里的一个 `meta.json` blob，和它描述的 before/after blob 处于同一个原子的 ref 更新中。唯一的例外是 `sequence`，一个普通计数器文件（第 4.3 节）。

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

一个 `call_id` 对应一个 change group（当前一个 Call 只改一个路径，但结构不假设这一点），序列化为 `refs/lens/calls/<call-id>` 指向的 commit 里的 `meta.json`（`ChangeRecord`，见 `lens-remote-executor` 的 `src/history.ts`）：

| 字段 | 说明 |
|---|---|
| `version` | 记录格式版本，当前为 1 |
| `workspaceId` | Core 的 Workspace 标识，见第 6.4 节 |
| `callId` | Core 的 Call 标识，同时是 ref 名 |
| `sequence` | 每个 Workspace 持久化单调递增，revert 按它的逆序应用 |
| `status` | `PREPARED` / `COMMITTED` / `ABORTED` / `UNKNOWN`，见第 6.1 节 |
| `createdAt` | |
| `files[].ordinal` | change group 内的顺序，同时是 tree 里 `<ordinal>.before`/`<ordinal>.after` 的名字 |
| `files[].absolutePath` / `files[].rootPath` | 解析后的绝对路径，以及它是在哪个 Workspace 根下解析出来的。多根 Workspace 下单独存相对路径不足以重新定位 |
| `files[].existedBefore` | 与 `beforeOid === null` 等价，两者都保留是为了让记录可独立解读 |
| `files[].beforeOid` | Call 之前的内容；文件当时不存在则为 null |
| `files[].afterOid` | Call 之后的内容；Call 之后文件不存在则为 null（例如 revert 删除了一个被创建的文件） |
| `requestDigest` / `reply` | 产生这条记录的请求摘要，以及当时返回的响应。两者一起构成幂等键，见第 6.2 节。为空表示这条记录没有可重放信息，只会禁用重放路径而不是报错 |

`sequence` 是唯一不在 Git 里的状态：`<workspace-id>/sequence` 一个计数器文件，读-加一-原子写，进程内按 Workspace 串行。放在 Git 里需要额外的 ref CAS 往返，而它本身不需要内容寻址。跨进程争用由第 4.1 节的状态目录锁排除，而不是靠 CAS。

`status` 变更不是原地修改：Executor 用同一批 blob 的 OID 重新生成一个 `meta.json`、以旧 commit 为 parent 提交、并移动 ref。旧 commit 因此变得不可达，由后续 gc 回收。

### 4.4 Git 具体怎么用

Git 在这里首先是 CAS 和快照存储，不是用户源码的版本管理。因此：

- **只写 blob 是不够的。** `git hash-object -w` 写出的 loose object 如果没有任何 ref 可达，会被 `git gc` prune（loose object 默认 `gc.pruneExpire` 两周，`--prune=now` 立即）。只把 OID 记在别处然后跑 `git gc` 会丢数据。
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
- **关掉自动 gc**（`gc.auto=0`，在 `git init` 之后设置），只在 `DeleteCallHistory` 删掉 ref 之后跑一次 `git gc --prune=now`（第 6.5 节），避免长驻进程里出现无法预期的并发 repack。删 ref 是让对象变得不可达，gc 才是真正释放；同一次 gc 也顺带回收 status 变更产生的孤儿 commit 并 pack refs。
- **对象格式用 SHA-256**（`git init --bare --object-format=sha256`）。这个仓库不与任何外部仓库互操作，没有 SHA-1 生态兼容负担，而 OID 在这里被当作完整性校验用，不只是名字。git 早于 2.29 会拒绝该参数，此时回退到默认格式；实际格式从 `git rev-parse --show-object-format` 读回，不假设。
- **每次记录用一个 `git fast-import` 加一个原子的 `update-ref --stdin`。** fast-import 自己不做 compare-and-swap，所以它只写 `refs/lens/staging/<call-id>`，从不直接动正式 ref；随后一个原子批次在"ref 仍然等于本次读到的值"的前提下把正式 ref 移过去，并删掉 staging ref。空的旧值表示"必须不存在"，正好是第一条记录需要的语义。这样丢失更新变成不可能，而不只是不太可能：per-Workspace 互斥和状态目录锁负责正常情况下不发生争用，CAS 负责其中任何一环出错、或仓库被本进程之外的东西碰过时不写坏。CAS 被拒绝时 staging ref 会残留（批次是原子的），必须删掉，否则那些对象永远不可回收。
- **状态变更与重试都 `from` 当前 ref**，所以被取代的 commit 在 ref 被删除之前一直可达。
- 代价：一次改动是 6 次 git 调用（PREPARED 与 COMMITTED 各 3 次：读 ref、fast-import、CAS）。相对一次 LLM 工具调用的往返可以忽略，但这是每个 `write_file`/`edit_file` 都要付的固定成本。
- **OID 在进程内计算，不额外调 git。** Git 的 blob id 就是 `"blob <字节数>\0" + 内容` 的哈希，所以 preflight 比对"磁盘当前内容 vs 记录的 `afterOid`"完全不需要 spawn。

## 5. 这解决了旧方案的哪些问题

对照第 7 节列出的旧方案缺陷：

| 旧缺陷 | 新方案 |
|---|---|
| 7.1 patch 无内容校验，行数碰巧一致就可能静默写错 | revert 前 preflight 比对"当前内容 OID == 记录的 `afterOid`"，不等则默认拒绝（第 6.3 节）。不再有盲应用。顺带解决了旧机制做不到的另一件事：只 revert 链条中间某一个 Call 会被识别为冲突，而不是留下一个不连贯的文件 |
| 7.2 "after" 是 Core 的推算 | 根除：after 由 Executor 产生并写盘，Core 不参与 |
| 7.3 `previous_content` 全量过 gRPC，超过 4 MiB 时改动生效但快照丢失 | 已解决：修改前内容不再回传 Core，编辑大文件不再触碰接收上限。另一个方向的上限已经显式化：`write_file` 的新内容仍然在请求里过线，但两侧 gRPC 上限现在都明确设为 16 MiB，Core 另外在发请求前把单次 Call 的内容/`new_string` 限制在 8 MiB 并给出可读错误，而不是让传输层抛 `RESOURCE_EXHAUSTED`。该失败发生在写盘之前，语义干净：文件没变、Call 失败、没有半条历史 |
| 7.4 只处理 UTF-8 文本，二进制文件被按文本 diff | 快照层按字节存 blob，不做文本 diff。残余限制只剩 `write_file` 的新内容仍然是 proto `string`（必须是合法 UTF-8）；Call 之前就已存在的非 UTF-8 字节现在能被精确保留和还原 |
| 7.5 revert 自身不进入变更记录，无法 undo revert | revert 也是一次 Executor mutation，用它自己的 `call_id` 记录，因此可以 revert 一个 revert |
| 7.6 revert 顺序依赖 `created_at` + `call_ordinal` 的猜测 | Executor 为每个 Workspace 分配持久化单调 `sequence`，按逆序还原，与 Core 传入 `call_ids` 的顺序无关。Core 侧的 `call_ordinal` tiebreak 随旧机制一起删除 |

## 6. 契约与生命周期

### 6.1 崩溃一致性

`PREPARED` → 原子写入 → `COMMITTED` 是写前意图记录：崩溃后一定能看到"有一次写入正在进行"。更重要的是**恢复是可判定的**，因为两个 OID 都已经记下来了。对每条 `PREPARED` 记录，Executor 哈希当前文件内容：

- 等于 `afterOid` → 写入已落盘，置 `COMMITTED`。
- 等于 `beforeOid`（或文件不存在且 `existedBefore` 为假）→ 写入没有发生，置 `ABORTED`。
- 两者都不等 → 置 `UNKNOWN`，该记录默认不可 revert（`RevertCall` 报 `unresolved`）。这与 Core 侧 `calls.outcome_unknown` 是同一类语义，不要自动重试。

判定是惰性的：`FileHistory.resolvePending` 在读到一条 `PREPARED` 记录时执行，没有启动扫描。没有任何东西依赖它被提前解决——在有人尝试 revert 之前，`PREPARED` 与 `COMMITTED` 的区别不影响任何行为。

原子写入用临时文件 + rename（`writeAtomic`），和 Core 的 `src/runtime/artifacts.ts` 同一种做法。rename 失败（Windows 上目标被其他进程占用是常见原因）的语义是"写入没有发生"，而不是"结果未知"，因为原文件仍然完整。

写入目标是 `WorkspaceFiles.canonical()` 解析出的真实路径，不是请求里的拼写。这有两个必要理由：rename-into-place 如果落在 symlink 上会把链接替换成普通文件，而不是写穿它；并且 `(workspace_id, call_id)` 的历史必须以真实文件为准，否则 `link/x.ts` 和 `real/x.ts` 会被记成两个互不相干的文件。

### 6.2 RPC 重试与幂等

Executor 有持久状态之后就能解决远程 RPC 最讨厌的一类问题：Executor 已经写成功、网络断开、Core 没收到响应、Core 重试。

幂等键是 `workspace_id` + `call_id` + 请求摘要（`requestDigest`：对决定效果的请求字段按固定顺序取 sha256）。change record 本身就是幂等记录，因此不需要额外存储：

- 键完全相同且记录为 `COMMITTED` → 直接返回记录下来的响应，不再碰文件。
- 记录为 `ABORTED` → 写入当时没有落盘，重试应当真的执行。
- 记录为 `UNKNOWN` → 报错，不猜。
- `call_id` 相同但摘要不同 → 报错。Core 侧一个 Call 的参数是不可变的，摘要不同意味着 Bug 或伪造，不是合法重试。

**调用顺序很关键：重放检查必须在 plan 之前。** 重试的 `edit_file` 如果先走 `planEdit`，会因为第一次已经改过而报 "old_string was not found"——这正是幂等要消除的失败。`write_file` 的重放还顺带避免了覆盖掉重试之间用户手动做的修改。

同一个文件的"读旧内容—记录—写盘—确认"整段由 `FileHistory.serialize` 按真实路径串行化。Core 的 Resource Claim 已经会把同文件的 Call 分开，但那是 Core 里的同步字符串比较，看不穿 symlink/junction/别名——只有 Executor 知道哪些拼写是同一个文件。把锁放在这里意味着历史完整性不依赖 Claim 的精度：两个并发写不可能都读到同一份"修改前"内容、然后各自记录一条与磁盘不符的链。

`RevertCall` 也走同一套锁。它要写哪些文件只有读完记录才知道，而读不需要锁，所以先算出锁集合、把每个受影响的文件按锁键排序去重后依次加锁，**再**取 Workspace 锁——与写入路径完全相同的获取顺序（先文件、后 Workspace），因此 revert 不可能持有 Workspace 锁再去等文件锁，两者不会死锁。排序避免两个 revert 互相死锁，按锁键去重避免同一个 revert 的两条路径折叠成同一把锁时自锁。加锁之后 `#plan` 才读取磁盘 OID，所以 preflight 看到的一定是最终状态。进入写入前还会复核"每条将要写的路径都在本次锁集合内"，把"记录在算完锁集合之后才出现"这种情况变成明确报错而不是无锁写入。

关于并行度要说清楚：路径锁只增加**同一个文件**的串行化。跨文件的历史写入本来就被 per-Workspace 锁串行（`sequence`、ref 更新都在里面），所以一个 Workspace 内并发写多个文件，git 部分一直是排队的；路径锁新增的只是同文件的 plan 与写盘部分。

`replay` 处理第一次尝试**已经结束**之后到达的重试。同一个 Call 仍在执行时到达的重复请求没有已提交记录可重放，由 `FileHistory.once` 处理：进程内按 `(workspace_id, call_id, 摘要)` 折叠成同一个 promise，工作只做一次，失败也一并报给两边。摘要进键是必要的——两个并发请求带同一个 `call_id` 但不同参数不能互相返回对方的答案，它们必须分开走并撞上摘要不一致的检查。

Core 侧已有面向 HTTP ingress 的重放机制（`src/store/store.ts` 的 `#ingressReplay`），术语和错误语义与它对齐。

### 6.3 RPC 形态

mutating RPC 携带稳定标识，并且不再回传文件内容：

- `WriteFileRequest`/`EditFileRequest` 增加 `string workspace_id` 和 `string call_id`，两者都必填：无法记录历史的写入直接失败，而不是静默产生不可 revert 的改动。
- `WriteFileResponse`/`EditFileResponse` 删除 `previous_existed` 和 `previous_content`。Core 不需要知道任何 snapshot 标识：`(workspace_id, call_id)` 就是历史主键。
- 新增 `RevertCall(workspace_id, repeated call_ids, call_id, force)`。Executor 查自己的历史，按 `sequence` 逆序模拟，对涉及的**所有**路径做完整 preflight，全部通过才开始写；任一不通过则返回 `conflicts` 且什么都不做。冲突是结构化返回值而不是 RPC 错误，Core 因此能把冲突路径放进模型可见的 Result，并把 Call 记成 `REVERT_CONFLICT` 失败。冲突原因有五种：`content_changed`、`unresolved`、`missing_record`（这个 Workspace 有历史，但没有这个 Call）、`no_history`（这个 Workspace 根本没有历史存储，通常意味着状态目录被替换过）、`outside_workspace`。区分后两者是刻意的：处理方式完全不同。`force = true` 只豁免前两种——它们都是"文件不是我们记录的那份"，由用户决定是否覆盖；**`outside_workspace` 永不豁免**，那是 Workspace containment 边界，`force` 不是它的绕过开关。
- `revert_call` 在发 RPC 之前用 Store 确认每个 `call_ids` 都是本 Project 的 Call、且属于本次调用的 Workspace。Executor 只知道调用方这一个 `workspace_id`，跨 Workspace 的目标本来会表现成"没有历史"，这个检查把它变成明确的错误。
- `DeleteFile` 删除：它唯一的用途是旧 revert 删除"Call 创建出来的文件"，现在这件事发生在 Executor 内部。
- 新增 `DescribeCallHistory(workspace_paths, workspace_id, call_ids, full_access)`：回答"现在执行 `RevertCall` 会发生什么"，但不执行。它跑的是**同一个** `#plan` 模拟，所以一次干净的预览和一次失败的 revert 不可能对同一份输入给出不同判断。只读且不加锁：`PREPARED` 记录的判定被计算但不写回（`#statusOf` vs `#resolvePending`），因此 UI 可以反复轮询而不与写入争锁、也不会修改记录。返回 `revertable`、按还原顺序排列的 `calls`（含 `status`/`sequence`/`paths`）、与 `RevertCall` 同一套词汇的 `conflicts`，以及"如果现在还原，每个路径的净效果"。**预览是快照不是承诺**：任何后续写入都能让它失效，所以 `RevertCall` 自己会重新模拟，绝不依赖之前的预览结果。Core 侧通过 `POST /api/v1/calls/revert-preview`（CALL-08）暴露给 UI；没有为它新增模型可见 Capability——`revert_call` 冲突时本来就什么都不写并结构化返回冲突，模型直接调用即可自我预检。

Core 侧对应改动：`revert_call`（`src/adapters/revert.ts`）从"读快照、算 patch、写回"变成一次 `RevertCall`，不再依赖 Store、ArtifactStore 或排序逻辑；`src/runtime/textdiff.ts`、`call_file_snapshots`、`CapabilityOutput.fileSnapshots`、`FileSnapshotOutput` 和快照 Artifact 路径全部删除。`CapabilityInvocation` 增加 `workspaceId`。`revert_call` 仍然是 Capability，仍然受 Policy 和 `workspace_write` effect 约束，Executor 仍然是唯一的路径校验边界——`RevertCall` 的路径来自历史记录而不是请求参数，所以 `FileHistory.revert` 接收一个注入的校验回调，并且用回调返回的路径写盘。

两个仓库各自维护一份 `proto/executor.proto`，没有 CI 检测漂移，契约改动必须同时落两侧。本次改动后两份副本内容一致。

### 6.4 Workspace 标识

历史按 Core 的 `workspace_id` 归档，但 `workspace_id` 是 Core 生成并存在 Core SQLite 里的 UUID，而 Workspace 的路径是可变的（`src/store/store.ts` 的 `#replaceWorkspacePaths`）。两个方向都要有定义：

- Core 库被重建或替换后，同一批物理目录可能拿到新的 `workspace_id`，旧历史成为孤儿。
- 同一个 `workspace_id` 可能被改指到不同的目录。

因此 change record 同时记录解析后的绝对路径和它所属的根（第 4.3 节）。以 `workspace_id` 为主键、把根路径当作校验信息：还原时若目标路径不在当前声明的 Workspace 根之内，按 Executor 既有的 containment 校验拒绝。孤儿历史只能手工清理 `EXECUTOR_STATE_DIR`：Executor 不自己过期历史（第 6.5 节）。

### 6.5 保留、GC 与迁移

- **谁删（已实现）。** Core 拥有归档策略（Task 归档、受控清理，见 [06 事务与恢复](./06-transactions-and-recovery.md)），因此删除只由 Core 显式驱动：`Store#purgeTaskRows` 在删行的同一个事务里收集被删 Call 的 `(workspace_id, call_id)`，返回给调用方，`src/runtime/cleanup.ts` 的 `applyPurge` 在事务提交之后调用 `DeleteCallHistory`。三个入口（`DELETE /api/v1/tasks/:task_id`、`POST /api/v1/runtime/maintenance/run`、`host.ts` 的定时保留任务）共用这一条路径。
- **Executor 不自己过期历史（明确决定）。** 没有体积/时间兜底：一个 Call 在 Core 说删之前一直可 revert，不会因为时间流逝而突然 `missing_record`。代价是 Core 数据库丢失或被重建后，Executor 侧历史成为孤儿并永久占用空间，只能手工清理 `EXECUTOR_STATE_DIR`。
- **状态目录不是缓存。** 它保存文件历史的唯一副本，删除它等于放弃所有可 revert 的历史；Workspace 里的文件本身不受影响，所以它对工作树的正确性不是必需的，但如果 revert 能力有价值就应当纳入备份。被替换之后可以通过 `Health` 的 `state_id` 变化识别，revert 会报 `no_history` 而不是含糊的 `missing_record`。
- **删除失败会永久泄漏。** `applyPurge` 让错误向上传播。SQLite 的删除已经提交、那些 `call_id` 不复存在，因此无法重试这一批；把失败暴露一次比悄悄咽掉更有用。
- **跨引用检查消失了。** 旧方案需要在物理删除前统计 Artifact 的跨 Task 引用（`src/store/store.ts` 的 `#purgeTaskRows`）。Git 的可达性天然承担这件事：blob 按内容寻址共享，删掉某个 Call 的 ref 不会影响另一个 Call 的可达对象。删 ref 之后 `git gc --prune=now` 即可。
- **迁移（已执行）。** 已有的 `call_file_snapshots` 行和它们的 patch Artifact 无法被新机制读取。因为仓库处于 v1 发布前，采用的决定是：**迁移之前的 Call 不可 revert**，`call_file_snapshots` 表随 Core 侧退役一并删除，不维护双读路径。迁移之前创建的数据库里，那张表和它引用的 Artifact 行会留在原处但不再被任何代码读取。

## 7. 旧方案与它的已知缺陷（已移除）

以下描述被本次改动取代的机制，保留用于对照、迁移和理解第 4 节每个设计选择针对的是什么问题。这些代码已经不在仓库里。

Executor 侧在 `write_file`/`edit_file` 时读取旧内容（`src/filesystem.ts` 的 `write`/`edit`），通过 gRPC 响应的 `previous_content` 把**修改前**的全量内容交给 Core；**修改后**的内容不过线，由 Core 自己推算（`src/adapters/executor.ts` 的 `writeResult`/`editResult`）：`write_file` 复用 Core 刚发出的 `content`，`edit_file` 用 `old_string`/`new_string`/`replace_all` 在 `previous_content` 上重放一次替换。Core 把 after→before 转成 patch（`src/runtime/textdiff.ts`：先裁掉共同前后缀，再只对残差做行级 LCS），经 gzip 存进 Artifact 内容寻址存储（`src/runtime/artifacts.ts`）。Artifact 字节在事务外先落盘，快照行由 `completeCall` 在把 Call 置为 `TERMINAL` 的同一个事务里写入（`src/store/store.ts`）；快照行放在独立的 `call_file_snapshots` 表，而不是 `result_artifacts`，确保它们不进入模型可见的 Result、不计入 `outputLimitBytes`。`revert_call`（`src/adapters/revert.ts`）按 `created_at` 降序、再按 `call_ordinal` 降序读取快照，读当前磁盘内容并应用 patch。

已知缺陷，按严重度排列，下文用 7.1-7.6 指代：

1. **patch 没有内容校验。** `applyReversePatch` 的 `keep`/`delete` 按位置计数，patch 里没有 context 行也没有内容哈希，`call_file_snapshots` 也没有记录"应用时文件本来应该是什么"。只有"当前行数 ≠ patch 消耗的行数"才会抛错；文件被改过但行数恰好没变时，patch 照旧在原位置应用，**静默产生错误内容**。`existed_before = 0` 的分支无条件删除路径。
2. **"after" 是 Core 的推算，不是观测。** 两个仓库没有共享代码，也没有检测漂移的 CI。Executor 侧任何规范化——补尾随换行、CRLF 转换、BOM、"首次匹配"定义不同——都会让已经存下的所有 patch 静默失效，且只在用户真的执行 revert 时才暴露。
3. **diff 不降低 wire 成本，且超限时会丢快照。** `previous_content` 全量过线。`src/adapters/executor.ts` 建 gRPC 客户端时没传 channel option，`@grpc/grpc-js` 1.14.4 的 `grpc.max_receive_message_length` 默认 4 MiB。编辑超过 4 MiB 的文件会得到最差组合：改动已生效、响应超限、Call 记成失败、没有任何快照。
4. **二进制/非 UTF-8 内容。** `textdiff.ts` 只按 UTF-8 文本处理；二进制文件被静默按文本 diff。这继承自 `read_file`/`write_file` 一直以来"把一切当文本"的限制，但风险从"覆盖写入整份内容"变成"用文本 patch 重建内容"，后果更隐蔽。
5. **revert 自身不进入变更记录。** `RevertAdapter` 直接调用 `writeFile`/`deleteFile` RPC 且不返回 `fileSnapshots`，所以 revert 不能被 revert。
6. **revert 顺序有残余不确定性。** `created_at` 只有毫秒精度，同一个 ModelAttempt 解析出的 Call 同毫秒是常态，判序主要靠 `call_ordinal`；没有 `call_ordinal` 的 Direct Call 在同一毫秒内相互之间仍无可靠顺序。

第 4 节的方案针对性地消除 1-6（见第 5 节对照表）。曾经考虑过在旧方案内部打补丁——让 Executor 返回 `content_sha256`、Core 校验自己推算的 after、不匹配时退回存整份 before——那只是在尽量修补 Core-side patch 架构，仍然需要两侧协议同步，也仍然留着 4 MiB 和 UTF-8 两个问题。历史既然下沉到 Executor，就没有必要再背这个复杂度，该提案作废。

## 8. 未解决的问题

已实现的部分见第 4-6 节。以下是本次刻意没有做的事和仍然需要决定的事。

1. **没有自动化测试。** 本次改动通过一次性脚本验证（共约 120 项检查）：Executor 侧的历史存储走了 23 项检查（链式 revert、跳过链条中间的 Call、同行数外部修改、二进制 before 内容、`PREPARED` 的三种恢复判定、`sequence` 跨重启、标识符注入），另外跑了一次真实 gRPC 端到端验证（两份 proto 副本互通、6 MiB 文件编辑、冲突拒绝与 `force`、越界路径拒绝）。幂等与 CAS 另有 21 项验证：重试的 `write_file`/`edit_file` 重放已记录的响应且不碰文件（后者在没有幂等时必然以 "old_string was not found" 失败）、同一个 `call_id` 配不同参数被拒绝、一个 `call_id` 只有一个 ref、状态变更 chain 在 prepared commit 之上、外部改动 ref 后下一次写入观察到新值而不是盲写、CAS 不残留 staging ref、`ABORTED` 记录的 replay 返回 null 让调用方真的重试。收紧后的 Claim 另有 17 项：与同文件写入仍然冲突、不同文件的 revert 可并行、同文件的 revert 串行、未知 Call/非文件 Capability/缺 path/跨 Workspace/集合中任一目标有问题都退回全局 Claim、policy 包装过的参数仍能解析。`DescribeCallHistory` 另有 31 项验证：预览与真实 revert 对同一输入给出一致结论、"链条中间单独 revert 不可行 / 整条链一起可行"、创建型 Call 预览为删除、`describe` 不落盘也不把 `PREPARED` 写成已判定、过期预览不构成授权、`force` 不豁免 `outside_workspace`。revert 与写入的互斥另有 8 项：同文件的 revert 与（经 symlink 拼写的）并发写只会得到两种串行结果之一而不会混合、竞态之后历史仍然连贯、多路径 revert 与针对这些路径的并发写都不死锁、两个路径集合重叠的 revert 不死锁、单个 revert 的两条路径折叠成同一把锁时不自锁。symlink 相关另有 16 项：通过 symlink 目录/文件别名写入都解析到真实路径、原子写入不再把 symlink 替换成普通文件、同一文件的多种拼写记进同一个历史键、三种拼写的并发写产生连贯的链并能整条还原、`revert_call` 的 Claim 采用 Result 里的真实路径因此两种拼写折叠成同一个资源、没有 Result 时退回参数路径且仍能靠目录包含判定冲突。状态目录与并发重复请求另有 12 项：`Health` 上报 `state_dir`/`state_id`、6 个并发重复 `edit_file` 只执行一次且返回同一份响应、参数不一致的并发重复不会互相返回对方的答案、`no_history` 与 `missing_record` 正确区分、状态目录被清空后 `state_id` 变化且 revert 报 `no_history`。收紧后的 `claimsConflict` 另有 18 项：目录写与其中文件写冲突、Workspace 根读与嵌套文件写冲突、兄弟路径不冲突、`/ws/src` 不包含 `/ws/srcx`、尾随分隔符与 `..` 归一化、大小写折叠按平台、`mcp:a` 不与 `mcp:ab` 冲突、`*` 与所有资源冲突。此外还有一次针对保留、锁和大小上限的验证（20 项：`git gc` 只释放被删 ref 的对象而保留其余、删除后变成 `missing_record`、未知 Workspace 不会被建出空仓库、12 个并发写拿到 12 个不同 `sequence`、第二个 Executor 拒绝启动、死 pid 与损坏 lock 文件都能被回收、6 MiB `write_file` 现在能过线）。这些脚本没有留在仓库里——仓库当前没有测试套件（见根 `AGENTS.md`）。如果要恢复测试，[08 测试与交付](./08-testing-and-delivery.md) 里的合同/故障测试边界适用于这里。
