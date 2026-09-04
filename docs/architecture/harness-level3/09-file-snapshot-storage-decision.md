<!-- Hallmark · pre-emit critique: P5 H5 E5 S5 R4 V4 -->

# 09 文件变更记录与 Revert 的存储决策

状态：设计参考和决策记录，不是当前执行基线。实际执行行为以项目源码（`src/runtime/textdiff.ts`、`src/runtime/artifacts.ts`、`src/runtime/calls.ts`、`src/adapters/executor.ts` 的 `writeResult`/`editResult`、`src/adapters/revert.ts`、`src/store/store.ts` 的 `completeCall`、`src/store/schema.ts` 的 `call_file_snapshots` 表）为准。第 6 节是尚未实现的设计意图。

本册记录两个决策：(1) `write_file`/`edit_file` 的文件变更记录（用于 `revert_call` Capability）为什么采用"应用层 Artifact + diff + gzip"，而不是常见的"影子 git 仓库"或"提交到用户真实仓库"；(2) 为什么 `terminal_command_run`/`git_run` 不记录、不可 revert。这是一次方案比较和取舍记录，不是通用最佳实践声明——结论强绑定 lens-core/lens-remote-executor 当前的进程拓扑。与代码冲突时以代码为根。

## 1. 范围：只记录 write_file/edit_file

`revert_call` 只能还原 `write_file`/`edit_file` 造成的变更。`terminal_command_run`/`git_run` **不记录、不可 revert**，这是明确的产品范围决策，不是技术上做不到：

- `write_file`/`edit_file` 的目标路径是请求参数的一部分，Executor 可以精确读到修改前的内容（`src/filesystem.ts` 的 `write`/`edit`），记录成本是固定的、可预测的。
- `terminal_command_run`/`git_run` 执行的是任意命令，可以触达调用方从未声明过的任意路径（见根 `README.md`/`AGENTS.md` 关于 Executor 不提供 OS 级沙箱的说明）。要发现"这次命令改了什么"，唯一可靠的办法是在命令执行前后对整个 Workspace 根目录做一次文件树快照并比较差异——这个方案曾经实现过（Executor 侧 `snapshotTree`/`diffSnapshots`，Core 侧把 `changed_files` 转成 patch），但每次终端/Git 调用都要多付出两次全树扫描的时间和内存成本，且成本随 Workspace 大小增长、与"这次命令到底改了几个文件"无关。在明确只需要覆盖 `write_file`/`edit_file` 之后，这部分实现已被移除。

## 2. write_file/edit_file 记录方式：考虑过的方案

| 方案 | 例子 | 优点 | 缺点 |
|---|---|---|---|
| 提交到用户真实 git 仓库 | Aider | 复用 git 的 diff/delta/压缩；按内容寻址，还原时天然能校验目标内容是否仍是记录时那份；`git log`/`diff`/`revert` 直接可用 | 污染用户真实历史；要求 Workspace 必须是 git 仓库；必须处理用户自己未提交的改动 |
| 影子 git 仓库（隐藏的独立 `.git`） | 据了解可能是 Claude Code 的机制（未在当前环境验证，置信度中等） | 同样获得 git 的内容寻址/delta 压缩和还原前校验，但不影响用户真实历史；不要求 Workspace 本身是 git 仓库 | 需要额外维护一份隐藏仓库状态（创建、GC）；必须避免与 Workspace 自身的 git 语义（nested repo、submodule、`.gitignore`）冲突 |
| 应用层 Artifact + diff（当前实现） | 本仓库 | 直接复用已有的 SQLite Store/Artifact 基础设施；Revert 粒度精确对应 Call；不需要 `git` 二进制或仓库初始化 | diff/去重/压缩是自行实现的，不如 git 对象模型久经考验；没有内容寻址校验，patch 按位置盲应用（见第 5.1 节）；目前只处理 UTF-8 文本 |

## 3. 为什么前两种方案不适合当前架构

Core 和 Executor 是完全独立的两个仓库/进程，可能运行在不同机器上，只通过 gRPC 端口通信（见根 `README.md`、`AGENTS.md`）。这个约束——多数同类工具比较时都不需要面对，因为它们通常是单进程、直接持有文件系统访问权限——决定了前两种方案的落地成本：

1. **文件真正所在的位置是 Executor，不是 Core。** 影子仓库或真实仓库提交都必须发生在 Executor 一侧。但 Revert 的决策逻辑（还原哪些 Call、按什么顺序应用，见 `src/adapters/revert.ts`）依赖 Store 里的 Call 历史，天然属于 Core。这意味着 Core 需要改成记录 git commit SHA 而不是 Artifact ID，且必须新增一批把 git 操作包成 gRPC 的 Executor RPC（`CommitSnapshot`、`CheckoutRef` 之类）——本质上是在 git 原语之上重新发明一遍"提交/还原"，并不比在 Artifact 表之上做同样的事更简单。
2. **`git` 会从"Agent 可选调用的工具"变成"Executor 自身的硬依赖"。** 目前 Executor 只有在 Agent 主动调用 `git_run` 时才需要 PATH 上有 `git`；这是 Agent 的选择，不是 Executor 运行的前提。如果 Executor 自己的变更记录机制也依赖 `git`，独立部署 `lens-remote-executor` 就不再是"`pnpm install && pnpm run build && pnpm run start` 就够了"，尤其是 Windows 上 `git` 并不默认存在。
3. **Executor 会从无状态变成有状态。** Executor 目前不持有任何跨请求状态（没有 SQLite，没有会话），这是刻意设计（见 [01 技术栈与模块](./01-stack-and-module-map.md)）。维护影子仓库需要 Executor 记住"哪个 Workspace 根对应哪个仓库"，并处理仓库的创建、GC、并发访问——这些都是新的生命周期管理责任，且要在同一个 Executor 实例服务多个 Project/Task 的多个 Workspace 根时正确隔离。
4. **提交到用户真实仓库尤其不适合本系统。** Capability 调用经常触达不属于任何 git 仓库的路径（任意 Workspace 根、`full_access` 越出 Workspace 边界），且 Agent 自己可以调用 `git_run`——如果 Executor 在 Agent 自己管理 git 状态的同时偷偷 auto-commit，两者交错会产生难以理解的历史（例如 Agent 正在 rebase 时被打断）。

## 4. 决策

保留当前实现。数据流是：

1. `lens-remote-executor` 侧在 `write_file`/`edit_file` 时读取旧内容（`src/filesystem.ts` 的 `write`/`edit`），通过 gRPC 响应的 `previous_content` 字段把**修改前**的全量内容交给 Core（`proto/executor.proto` 的 `WriteFileResponse`/`EditFileResponse`）。
2. "修改后"的内容**不过线**，由 Core 自己推算（`src/adapters/executor.ts` 的 `writeResult`/`editResult`）：`write_file` 直接复用 Core 刚刚发出去的 `content`；`edit_file` 用 `old_string`/`new_string`/`replace_all` 在 `previous_content` 上重放一次替换。这是当前方案最脆弱的一环，见第 5.2 节。
3. Core 把 after→before 转成 patch（`src/runtime/textdiff.ts`：先裁掉共同前后缀，再只对残差做行级 LCS，无外部依赖），经 gzip 存进已有的 Artifact 内容寻址存储（`src/runtime/artifacts.ts`）。
4. Artifact 字节在事务外先落盘，快照行则由 `completeCall` 在把 Call 置为 `TERMINAL` 的同一个事务里写入（`src/store/store.ts`）：文件改动成功和"这次改动可以被 revert"必须同时可见，否则中间崩溃会留下一个成功的 Call，磁盘上有改动却永远无法还原，而且没有任何记录能事后识别出这种情况。未被引用的 Artifact 是可回收的垃圾，缺失的快照行不是。
5. 快照行放在独立的 `call_file_snapshots` 表（`src/store/schema.ts`）——而不是 `result_artifacts`——确保这些数据永远不进入模型可见的 Result 或计入 Capability 的 `outputLimitBytes`。

`terminal_command_run`/`git_run` 完全不参与这套机制（见第 1 节）。

这个方案的核心优势是"零新增运行时依赖"：不需要 `git` 二进制、不需要 Executor 持有状态、不需要 Workspace 是一个仓库，且和现有的 Call/Result/Artifact 数据模型（见 [05 调用、执行和 Result](./05-invocation-execution-result.md)）自然契合，Revert 粒度精确到 Call。`revert_call` 本身是 `src/adapters/revert.ts` 注册的 Capability，目前未在 05 分册中单独说明，属于已知的文档差距。

关于 diff 算法本身：`createReversePatch` 先按行裁掉 after/before 的共同前缀和共同后缀，再只对中间的残差跑 LCS，`maxLcsCells` 只约束残差。这一步不是可选优化。`write_file`/`edit_file` 几乎总是重写一个连续区域，裁剪后残差通常只有几行；不裁剪的话，一个 4000 行文件的单行修改要建 1600 万格的 DP 表（本机实测约 334 ms 的同步阻塞，而裁剪后约 0.4 ms），而 10 万行文件的单行修改会直接超过 `maxLcsCells` 退回存整份文件。这段计算跑在 Core 的事件循环上、位于 Call 执行路径内，阻塞代价由所有并发 Agent、HTTP 请求和 SSE 共同承担。

## 5. 已知差距

按严重度排列。5.1 和 5.2 是同一个根因的两面，也是"git 对象模型天然避免、当前方案不能"的真正主要差距——不是 5.4 的二进制问题。三者共用第 6 节的一个修法。

### 5.1 patch 没有内容校验

`applyReversePatch`（`src/runtime/textdiff.ts`）的 `keep`/`delete` 是按位置计数的，patch 里既没有 context 行也没有内容哈希，`call_file_snapshots` 也没有记录"应用这个 patch 时文件本来应该是什么内容"。后果：

- 只有当"当前行数 ≠ patch 消耗的行数"时才会抛错（`The stored patch no longer applies to the current file content.`）。
- 如果文件在快照之后被改过、但行数恰好没变，patch 会照旧在原位置应用，**静默产生错误内容**。行数变了但对不上的情况会抛错，错误信息也无法区分"文件被动过"和"记录本身有问题"。
- `existed_before = 0` 的分支（`src/adapters/revert.ts` 的 `#revertOne`）无条件删除该路径，即使那里现在已经是别的东西。

`src/adapters/revert.ts` 里"读当前磁盘内容而不是假设没人动过"的说法方向是反的：正因为拿的是当前内容，"当前内容仍然逐字节等于记录时那份 after"才成为硬前提。

### 5.2 "after" 是 Core 的推算，不是观测

见第 4 节第 2 步。`write_file` 假设 Executor 原样写入了 Core 发出的 `content`；`edit_file` 假设 Executor 的替换语义与 Core 的 `String.prototype.replace`/`replaceAll` 完全一致。两个仓库没有共享代码，也没有检测这种漂移的 CI（见根 `AGENTS.md`）。Executor 侧任何规范化——补尾随换行、CRLF 转换、BOM、"首次匹配"定义不同——都会让**已经存下的所有 patch 静默失效**，而且只在用户真的执行 revert、改写自己的文件时才暴露。

### 5.3 diff 不降低 wire 成本，且超限时会丢快照

`previous_content` 是全量过线的，diff 只省存储不省带宽。`src/adapters/executor.ts` 创建 gRPC 客户端时没有传任何 channel option，而 `@grpc/grpc-js` 1.14.4 的 `grpc.max_receive_message_length` 默认是 4 MiB（`DEFAULT_MAX_RECEIVE_MESSAGE_LENGTH`；发送方向默认无限制）。于是编辑一个超过 4 MiB 的文件会得到最差的组合：磁盘上的改动已经生效，响应超限，Call 被记成失败，**且没有任何快照**。这需要一个显式决策：抬高上限、在 Executor 侧就拒绝这么大的文件、或者把增量计算移到 Executor 侧（见第 6.6 节）。

### 5.4 二进制/非 UTF-8 内容

`src/runtime/textdiff.ts` 只按 UTF-8 文本处理内容；真正的二进制文件会被静默地按文本方式 diff，可能产生损坏的还原结果——这是继承自 `read_file`/`write_file` 一直以来"把一切当文本"的既有限制，不是 diff 化引入的问题，但风险从"覆盖写入整份内容"变成了"用文本 patch 重建内容"，出错的后果更隐蔽。

缓解方向不再是在 Core 里做 `TextDecoder(..., { fatal: true })` 嗅探：Executor 侧的 `read`/`write` 已经先把内容当 UTF-8 解过一遍，Core 拿到的字符串本身就是有损结果，在 Core 里嗅探只能抓到一部分。第 6 节的内容哈希更强——非 UTF-8 文件重新编码后哈希对不上，revert 会直接拒绝，而不是写坏文件。

### 5.5 revert 自身不进入变更记录

`RevertAdapter` 直接调用 `writeFile`/`deleteFile` RPC，且不返回 `fileSnapshots`，所以 revert 造成的写入没有被记录，revert 不能被 revert。这是当前的取舍，之前没有写进本册。

### 5.6 revert 顺序的残余不确定性

`src/adapters/revert.ts` 按 `created_at` 降序、再按 `call_ordinal` 降序还原。`created_at` 只有毫秒精度，同一个 ModelAttempt 解析出的 Call 在同一个循环里创建，同毫秒是常态，所以实际判序主要靠 `call_ordinal`（对争用同一路径的 Call 而言，它也就是派发顺序：同资源写 Claim 会串行化，分区按生成顺序执行）。没有 `call_ordinal` 的 Direct Call 在同一毫秒内相互之间仍然没有可靠顺序。这种情况下第 6 节的哈希校验是最后一道防线：把"猜错顺序"从写坏文件变成拒绝执行。

## 6. 待实现：内容哈希校验（需要跨仓库改动）

设计意图，**尚未实现**。目标是用一个便宜的改动同时收口 5.1、5.2、5.4：让 Executor 报告它实际写入磁盘的字节的 sha256。

### 6.1 契约改动

两侧各自的 `proto/executor.proto` 副本都要改（本仓库一份，`lens-remote-executor` 一份，没有 CI 检测漂移）：

```proto
message WriteFileResponse {
  string relative_path = 1;
  int64 bytes = 2;
  bool previous_existed = 3;
  string previous_content = 4;
  string content_sha256 = 5;  // sha256 of the bytes actually written to disk
}

message EditFileResponse {
  string relative_path = 1;
  int32 replacements = 2;
  int64 bytes = 3;
  string previous_content = 4;
  string content_sha256 = 5;  // sha256 of the bytes actually written to disk
}
```

字段号是追加的，与旧 Executor 线兼容：字段缺失时 `@grpc/proto-loader`（`defaults: true`）给出空字符串，Core 必须把空串当作"未知"，不能当作"哈希不匹配"。

### 6.2 Executor 侧

`write`/`edit` 写盘后计算实际写入字节的 sha256 并填入响应。Executor 不需要为此保存任何跨请求状态，第 3 节的无状态约束不受影响。

### 6.3 Core 记录时（`src/adapters/executor.ts`）

`writeResult`/`editResult` 拿到 `content_sha256` 后立刻校验自己推算的 after：`sha256(Buffer.from(afterContent, 'utf8'))` 必须与之相等。不相等就说明 5.2 的漂移已经发生——此时**不要存 patch**，直接存整份 `before`（复用 `textdiff.ts` 已有的 `{ full: before }` 形态，与 `maxLcsCells` 兜底同一个机制），因为整份 before 的还原不依赖任何 after 假设。这样漂移在记录时就自愈，而不是留到 revert 时才炸。

### 6.4 存储

`call_file_snapshots` 增加 `after_sha256 TEXT`，可空。可空是必要的：`src/store/schema.ts` 只有 `CREATE TABLE IF NOT EXISTS`，没有 ALTER 迁移路径，已有库不会自动获得这一列；而 `pnpm run storage:rebuild` 按 Event Log 里每行实际存在的列重放（`src/entry/rebuild.ts`），可空新列能正常重建，`NOT NULL` 不能。

### 6.5 Core revert 时（`src/adapters/revert.ts`）

- `existed_before = 1`：读到当前内容后，先比较 `sha256(Buffer.from(content, 'utf8'))` 与 `after_sha256`，不等就以专门的错误码拒绝，不要应用 patch。
- `existed_before = 0`：删除前做同样的比较，不等就拒绝删除。
- `after_sha256` 为 NULL（旧行或旧 Executor）：按"无法校验"拒绝，错误信息要让用户看出是记录方式过旧，而不是文件被改过。
- `{ full: before }` 形态的快照不依赖 after，技术上可以在校验失败时仍然强制还原；如果要提供这个出口，必须是显式参数，不能是默认行为。

### 6.6 一个更大的备选：把增量计算移到 Executor 侧

如果要同时解决 5.3 的带宽和 4 MiB 问题，可以让 Executor 直接返回增量而不是 `previous_content` 全量。此时**不要**把 `textdiff.ts` 的 LCS opcode 流搬过去——两个仓库各维护一份 LCS 实现，正是 `AGENTS.md` 警告的那类漂移源。应该在 proto 里定义一个简单到不可能实现出分歧的形态，例如 `prefix_len`/`suffix_len`/`before_middle` 三个字段，按字节而不是按行：共同前后缀的长度定义是唯一的，中间段原样传，还原就是 `after[:prefix_len] + before_middle + after[len-suffix_len:]`。这样 after 变成观测值而不是推算值，wire 成本正比于改动大小，按字节还能顺带绕开 5.4 里 diff 环节的 UTF-8 假设（`read_file`/`write_file` 自身的 UTF-8 限制仍然存在）。代价是一次需要协调两侧的契约改动，且 Core 必须保留现有 patch 的读取路径来还原旧快照。



7 修改意见：

按你这两条意见，这份文档不适合“局部修补”，而应该把核心决策直接翻转。

当前文档选择的是 Core 持有 Artifact/patch/snapshot，Executor 尽量无状态，并且把“Git 会成为 Executor 硬依赖”“Executor 需要持久状态”列为反对影子 Git 的关键理由。 现在你明确接受：

文件修改相关的 artifact / snapshot / history 全部归 Executor 持有；Executor 可以依赖 Git。

那么原第 3、4、6 节的主要前提都已经失效。尤其没必要继续做当前第 6 节那种“Executor 算 SHA256 → Core 继续自己推算 after → Core 存 patch”的折中方案。当前文档自己已经指出这个架构存在 after 推算、4 MiB wire、UTF-8 patch、revert 顺序等问题。

我建议的新架构

最合理的边界变成：

Core 管 Call 语义；Executor 管文件事实。

也就是说，Core 仍然负责 call_id、Agent/Task、权限、选择“要 revert 哪个 Call”等业务语义；但是：

Core
  │
  │ write_file(call_id, workspace_id, ...)
  ▼
Executor
  ├─ Workspace
  │    └─ 实际文件
  │
  └─ Executor State
       ├─ file-history metadata
       └─ Git object/history store

文件修改前后的内容、hash、存在性、修改顺序、snapshot、revert 数据都不再回传给 Core 保存。

这里我反而不建议简单做一个隐藏 .git 放进 Workspace。更好的实现是 Executor 自己管理一个位于 Workspace 外部的 bare/history Git repo，例如：

executor-state/
└─ workspaces/
   └─ <workspace-id>/
      ├─ history.git/
      └─ history.sqlite

这样既利用 Git 的内容寻址、压缩、对象校验和 GC，又完全不碰用户自己的 .git、branch、index、.gitignore、rebase、submodule。

而且对于目前只支持 write_file/edit_file revert 的范围，没必要对整个 Workspace 做 Git snapshot。Executor 已经确切知道哪个路径被修改，只存被修改文件的 before/after blob 即可。

一次 write/edit 的推荐流程

Executor 收到 call_id 后：

read exact before bytes
        │
        ├── before object
        │
compute exact after bytes
        │
        ├── after object
        ▼
persist PREPARED history record
        │
        ▼
atomic filesystem write
        │
        ▼
mark history record COMMITTED

记录大概只需要：

call_id
workspace_id
sequence
path
existed_before
before_oid
after_oid
status
created_at

如果一个 Call 将来能修改多个文件，则一个 call_id 对应一个 change group。

这里的关键变化是：after 不再由 Core 推算，而是 Executor 自己产生并实际写盘的那份 bytes。

因此当前 5.2 的根本问题直接消失，而不是再靠 SHA256 检查 Core 是否猜对。当前第 4 节明确说明 Core 现在需要重放 edit_file 来推算 after，这正是文档自己认为最脆弱的一环。

Git 建议怎么用

我倾向于把方案称作：

Executor-local Git-backed File History

而不是“shadow git workspace”。

Git 在这里首先承担 CAS / snapshot storage，不是承担用户源码版本管理。

如果只是：

git hash-object -w

然后把 OID 放 SQLite，之后直接跑 git gc 是有坑的——因为没有 Git ref 可达的对象可能被 prune。

所以建议每个有效 change record 最终对应一个 Git commit/ref，或者构造一个 synthetic tree，把 before/after blobs 变成 reachable objects。例如概念上：

refs/lens/calls/<call-id>
          │
        commit
          │
         tree
       /      \
   before     after

真实实现可以再优化为一个 manifest + 多文件 blobs。

这样 Git 自己就能安全 pack、delta、gc，同时完全不需要把 Workspace 变成 Git repo。

这篇文档具体怎么改
当前章节	建议
开头决策摘要	从“为什么采用 Core Artifact + diff + gzip”改成“为什么文件历史由 Executor 独占，并采用 Git-backed storage”
§1 Scope	保留 write_file/edit_file 可 revert、terminal/git 不 revert；增加“所有 file-history state 均归 Executor”
§2 方案比较	新增并选中 Executor-local Git history store；Core Artifact+diff 改为旧方案
§3	基本重写。当前 3.2“不能接受 Git 硬依赖”和 3.3“Executor 必须无状态”应删除
§3.1	不再说 revert 天然属于 Core；改成 Core 负责选择 Call，Executor 负责存储和执行文件级 revert
§3.4	“不能污染用户真实仓库”继续保留，而且成为采用独立 bare repo 的理由
§4 Decision	完全重写为 Executor-local history 数据流
§5.1	“patch 没内容校验”变成旧架构被淘汰的理由；新设计按 after OID 强校验
§5.2	删除作为现存问题；Executor 不再让 Core 推算 after
§5.3	基本解决：previous_content 不再过 gRPC
§5.4	Git blob 按 bytes 存储后，snapshot 层不再受 UTF-8 diff 限制
§5.5	建议顺手解决：revert 本身也作为一次 Executor mutation 记录，因此可以 undo revert
§5.6	不再依赖 created_at + call_ordinal；Executor 为 Workspace 分配持久化单调 sequence
§6 SHA256 proposal	整节删除/降级为旧方案；换成 Executor History Store 的契约设计
新增章节	crash consistency、RPC retry/idempotency、GC/retention、workspace identity、Executor migration

当前 §6 的 SHA256 方案实际上是在尽量修补 Core-side patch 架构，并且仍需要两仓库协议同步。 如果已经决定把历史真正下沉 Executor，就没有必要再背这个复杂度。

gRPC 我也建议顺带调整

不要再返回：

previous_content

甚至 Core 都不一定需要知道 snapshot_id。

直接让所有 mutating RPC 带一个稳定的：

string call_id;
string workspace_id;

Executor 自己用：

(workspace_id, call_id)

作为历史主键即可。

于是：

Core:
revert_call(call_id)

↓

Executor RPC:
RevertCall(workspace_id, call_id)

Executor 查自己的 history，先做完整 preflight：

current OID == recorded after OID ?

全部通过才开始恢复。

不相等：

REVERT_CONFLICT

默认拒绝，不做盲 patch。

只有明确的 force=true 才允许覆盖。

这比当前 applyReversePatch 的“行数碰巧一致就可能静默写错”安全得多。该风险正是当前文档 5.1 指出的核心问题。

还有一个我认为很值得同时纳入的变化：幂等

既然 Executor 已经有持久状态，就可以解决远程 RPC 最讨厌的一类问题：

Executor 已经写成功
        ↓
网络断开
        ↓
Core 没收到 response
        ↓
Core retry

现在可以按 call_id 做真正的 executor-side idempotency。

同一个：

workspace_id + call_id + request digest

再次到来时，直接返回已经完成的结果，而不是再次 edit/write。

这实际上是把“Executor 有状态”从原文所谓的缺点，变成 standalone remote executor 的一个重要可靠性能力。

有一点我建议不要随这次一起扩大：terminal_command_run/git_run 的任意文件修改追踪。

“允许 Git 作为依赖”并不意味着 arbitrary shell command suddenly 能低成本可靠 revert。要发现任意命令碰过哪些文件，仍然基本需要工作树扫描或更强的 OS sandbox/file tracing；当前文档对此的分析仍然成立。

所以第一阶段最好仍然是：

write_file/edit_file
    → 强保证、Executor 持久化、可 revert

terminal_command_run/git_run
    → 不承诺 snapshot/revert

这样改完以后，这篇 ADR 的整体逻辑会清楚很多：不是“Core 如何保存远端文件的 patch”，而是“文件历史天然跟随持有文件系统的 Executor；Core 只持有调用语义”。

我会优先采用这个边界。