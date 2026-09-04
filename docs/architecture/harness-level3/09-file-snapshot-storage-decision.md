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
