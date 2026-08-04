<!-- Hallmark · pre-emit critique: P5 H5 E5 S5 R4 V4 -->

# 03 SQLite 与数据存储

本册定义 SQLite 所有权、核心 DDL、索引、Message 复制、Result 引用和 Artifact 文件。

## 1. 数据库所有权

Store Actor 持有唯一写连接。业务模块只能提交 Store Command。业务模块不得：

- 导入 SQLite Driver。
- 执行任意 SQL。
- 持有 transaction callback。
- 在事务内调用模型、Worker、插件、配置解析器或 Compaction。

Snapshot 使用独立只读连接。Snapshot 必须在一个只读事务中完成。

## 2. PRAGMA

Store 打开数据库后执行：

```sql
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA synchronous = NORMAL;
PRAGMA busy_timeout = 5000;
PRAGMA temp_store = MEMORY;
```

实现必须检查返回值。无法启用 WAL 或 foreign key 时，启动失败。

## 3. Task、Agent 和 Session

```sql
CREATE TABLE tasks (
  task_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  agent_seq_high_water INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE TABLE agents (
  agent_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
  parent_agent_id TEXT REFERENCES agents(agent_id) ON DELETE RESTRICT,
  is_subagent INTEGER GENERATED ALWAYS AS (
    CASE WHEN parent_agent_id IS NULL THEN 0 ELSE 1 END
  ) STORED,
  name TEXT NOT NULL,
  model TEXT NOT NULL,
  model_reasoning_effort TEXT NOT NULL,
  policy_preset TEXT NOT NULL,
  created_seq INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  CHECK (is_subagent IN (0, 1))
) STRICT;

CREATE TABLE agent_sessions (
  session_id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL UNIQUE REFERENCES agents(agent_id) ON DELETE CASCADE,
  current_run_id TEXT REFERENCES runs(run_id) ON DELETE SET NULL,
  pending_seq_high_water INTEGER NOT NULL DEFAULT 0,
  context_ordinal_high_water INTEGER NOT NULL DEFAULT 0,
  context_revision INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
```

Store 必须验证 Parent 与 Child 属于同一 Task。Store 必须拒绝 Parent 环。

`is_subagent` 是生成列。`subagent_list` 不是数据库字段。

## 4. Message 与 PendingMessage

```sql
CREATE TABLE messages (
  message_id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(agent_id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('system', 'user', 'assistant', 'tool')),
  origin TEXT NOT NULL CHECK (origin IN ('system', 'user', 'llm', 'agent')),
  origin_agent_id TEXT REFERENCES agents(agent_id) ON DELETE SET NULL,
  body_text TEXT NOT NULL,
  structured_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE TABLE pending_messages (
  pending_message_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES agent_sessions(session_id) ON DELETE CASCADE,
  message_id TEXT NOT NULL UNIQUE REFERENCES messages(message_id) ON DELETE CASCADE,
  pending_seq INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (session_id, pending_seq)
) STRICT;
```

Store 不能使用 `MAX(pending_seq)+1`。它必须递增 `agent_sessions.pending_seq_high_water`。

Store 必须验证 Message 的 `agent_id` 与目标 Session 的 Agent 相同。跨 Agent send 和 broadcast 必须先为每个目标创建独立 Message。

## 5. Run 与 Step

```sql
CREATE TABLE runs (
  run_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES agent_sessions(session_id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (
    status IN ('READY', 'RUNNING', 'WAITING',
               'COMPLETED', 'FAILED', 'CANCELLED', 'INTERRUPTED')
  ),
  created_at TEXT NOT NULL,
  started_at TEXT,
  ended_at TEXT,
  error_code TEXT,
  revision INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE TABLE steps (
  step_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  step_ordinal INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (
    status IN ('MODEL_STREAMING', 'WAITING_CALLS',
               'COMPLETED', 'FAILED', 'CANCELLED', 'INTERRUPTED')
  ),
  model TEXT NOT NULL,
  model_reasoning_effort TEXT NOT NULL,
  context_revision_at_start INTEGER NOT NULL,
  context_high_water INTEGER NOT NULL,
  assistant_message_id TEXT REFERENCES messages(message_id) ON DELETE SET NULL,
  stream_closed INTEGER NOT NULL DEFAULT 0 CHECK (stream_closed IN (0, 1)),
  call_ordinal_high_water INTEGER NOT NULL DEFAULT 0,
  partition_ordinal_high_water INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  stream_closed_at TEXT,
  ended_at TEXT,
  error_code TEXT,
  revision INTEGER NOT NULL DEFAULT 0,
  UNIQUE (run_id, step_ordinal)
) STRICT;
```

Step 只保存 Context revision 和 ordinal 高水位。它不保存不可变 PromptManifest，也不保证逐字重建旧 Prompt。

## 6. Call 分区

```sql
CREATE TABLE call_partitions (
  partition_id TEXT PRIMARY KEY,
  step_id TEXT NOT NULL REFERENCES steps(step_id) ON DELETE CASCADE,
  partition_ordinal INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('parallel', 'serial')),
  is_closed INTEGER NOT NULL DEFAULT 0 CHECK (is_closed IN (0, 1)),
  started_at TEXT,
  completed_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (step_id, partition_ordinal)
) STRICT;

CREATE TABLE calls (
  call_id TEXT PRIMARY KEY,
  step_id TEXT REFERENCES steps(step_id) ON DELETE CASCADE,
  partition_id TEXT REFERENCES call_partitions(partition_id) ON DELETE CASCADE,
  call_ordinal INTEGER,
  provider_call_id TEXT,
  source TEXT NOT NULL CHECK (source IN ('user', 'llm')),
  requested_capability TEXT NOT NULL,
  capability_id TEXT,
  capability_definition_digest TEXT,
  arguments_json TEXT,
  policy_value TEXT CHECK (
    policy_value IS NULL OR policy_value IN (
      'read_only', 'workspace_write', 'external', 'ask', 'auto_approve'
    )
  ),
  effect_scope TEXT CHECK (
    effect_scope IS NULL OR effect_scope IN (
      'read_only', 'workspace_write', 'external', 'full'
    )
  ),
  concurrency_json TEXT NOT NULL,
  state TEXT NOT NULL CHECK (
    state IN ('WAITING_USER', 'QUEUED', 'EXECUTING', 'COMPLETED', 'YIELDED')
  ),
  outcome TEXT CHECK (
    outcome IS NULL OR outcome IN (
      'success', 'failed', 'cancelled', 'interrupted'
    )
  ),
  outcome_unknown INTEGER NOT NULL DEFAULT 0 CHECK (outcome_unknown IN (0, 1)),
  error_code TEXT,
  client_id TEXT,
  client_request_id TEXT,
  client_request_digest TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  completed_at TEXT,
  yielded_at TEXT,
  revision INTEGER NOT NULL DEFAULT 0,
  CHECK (
    (state IN ('WAITING_USER', 'QUEUED', 'EXECUTING') AND outcome IS NULL)
    OR
    (state IN ('COMPLETED', 'YIELDED') AND outcome IS NOT NULL)
  ),
  CHECK (
    (source = 'llm' AND step_id IS NOT NULL
                    AND partition_id IS NOT NULL
                    AND call_ordinal IS NOT NULL
                    AND client_id IS NULL
                    AND client_request_id IS NULL
                    AND client_request_digest IS NULL)
    OR
    (source = 'user' AND step_id IS NULL
                      AND partition_id IS NULL
                      AND call_ordinal IS NULL
                      AND client_id IS NOT NULL
                      AND client_request_id IS NOT NULL
                      AND client_request_digest IS NOT NULL)
  ),
  CHECK (
    (capability_id IS NOT NULL AND capability_definition_digest IS NOT NULL)
    OR
    (source = 'llm' AND error_code IS NOT NULL)
  ),
  CHECK (source = 'llm' OR state <> 'YIELDED')
) STRICT;
```

`concurrency_json` 保存分析结果、规范化资源键、读集合、写集合和降级原因。它不保存业务正文。

Direct Call 的 `client_request_digest` 覆盖 Capability selector 和规范化参数。Store 使用它判断同一请求键是否绑定相同内容。

Partition 完成条件为：

- `is_closed=1`。
- Partition 内所有 Call 为 `COMPLETED` 或 `YIELDED`。

只有前面所有 Partition 已完成时，Scheduler 才能启动当前 Partition。

## 7. Result 与 Artifact

```sql
CREATE TABLE results (
  result_id TEXT PRIMARY KEY,
  call_id TEXT NOT NULL UNIQUE REFERENCES calls(call_id) ON DELETE CASCADE,
  normalized_text TEXT,
  structured_json TEXT,
  truncated INTEGER NOT NULL DEFAULT 0 CHECK (truncated IN (0, 1)),
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE artifacts (
  artifact_id TEXT PRIMARY KEY,
  producer_call_id TEXT REFERENCES calls(call_id) ON DELETE SET NULL,
  file_path TEXT NOT NULL UNIQUE,
  sha256 TEXT NOT NULL,
  byte_length INTEGER NOT NULL CHECK (byte_length >= 0),
  media_type TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE result_artifacts (
  result_id TEXT NOT NULL REFERENCES results(result_id) ON DELETE CASCADE,
  artifact_id TEXT NOT NULL REFERENCES artifacts(artifact_id) ON DELETE RESTRICT,
  ordinal INTEGER NOT NULL,
  PRIMARY KEY (result_id, artifact_id),
  UNIQUE (result_id, ordinal)
) STRICT;
```

每个 Call 最多有一个 Result。Result 形成后不再编辑。大内容必须写入 Artifact 文件。

Artifact 文件采用应用管理的稳定路径。数据库保存 SHA-256 和字节长度。读取时可以验证文件。

本架构不使用 Content Store，也不按正文摘要合并 Message 或 Result。

## 8. ContextItem

```sql
CREATE TABLE context_items (
  context_item_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES agent_sessions(session_id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (
    kind IN ('message', 'result', 'artifact', 'compaction')
  ),
  message_id TEXT REFERENCES messages(message_id) ON DELETE RESTRICT,
  result_id TEXT REFERENCES results(result_id) ON DELETE RESTRICT,
  artifact_id TEXT REFERENCES artifacts(artifact_id) ON DELETE RESTRICT,
  visible INTEGER NOT NULL DEFAULT 1 CHECK (visible IN (0, 1)),
  created_at TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  UNIQUE (session_id, ordinal),
  CHECK (kind <> 'compaction' OR visible = 1),
  CHECK (
    (kind IN ('message', 'compaction')
      AND message_id IS NOT NULL
      AND result_id IS NULL
      AND artifact_id IS NULL)
    OR
    (kind = 'result'
      AND message_id IS NULL
      AND result_id IS NOT NULL
      AND artifact_id IS NULL)
    OR
    (kind = 'artifact'
      AND message_id IS NULL
      AND result_id IS NULL
      AND artifact_id IS NOT NULL)
  )
) STRICT;
```

Store 使用 `context_ordinal_high_water` 分配追加 ordinal。每次追加、编辑、可见性修改、重排或 Compaction 都必须递增 `context_revision`。重排可以重新编号未锁定范围。重排必须在一个事务中先移动到临时 ordinal，再写最终 ordinal。

`kind=compaction` 使用 Message 保存压缩正文。数据库不保存独立 Compaction 表或当前 Compaction 指针。

Store 从全部 ContextItem 中查询 ordinal 最大的 `kind=compaction`，不能先按 `visible` 过滤。该 Compaction 必须保持可见。它之前的范围在当前 Session 中锁定。Context Builder 只在确定边界后过滤范围内的不可见项。

## 9. Agent Capability 暴露

```sql
CREATE TABLE agent_capabilities (
  agent_id TEXT NOT NULL REFERENCES agents(agent_id) ON DELETE CASCADE,
  capability_id TEXT NOT NULL,
  definition_json TEXT NOT NULL,
  definition_digest TEXT NOT NULL,
  assigned_by TEXT NOT NULL,
  assigned_at TEXT NOT NULL,
  PRIMARY KEY (agent_id, capability_id)
) STRICT;
```

`definition_json` 是 Agent 当前暴露给模型的 Definition。用户手动刷新时，Store 在一个事务中替换该 Agent 的暴露集合。

配置或 Registry 变化不得自动修改这些行。用户只能在 Agent 没有非终态 Run 时刷新并替换这些行。Call 创建时复制 `definition_digest`。如果对应 Adapter 已不可用，Call 失败。

## 10. 索引

```sql
CREATE INDEX idx_agents_task_parent
  ON agents(task_id, parent_agent_id, created_seq);

CREATE INDEX idx_pending_session_seq
  ON pending_messages(session_id, pending_seq);

CREATE INDEX idx_context_session_ordinal
  ON context_items(session_id, ordinal DESC);

CREATE INDEX idx_steps_run_status
  ON steps(run_id, status);

CREATE INDEX idx_partitions_step_order
  ON call_partitions(step_id, partition_ordinal);

CREATE INDEX idx_calls_partition_state
  ON calls(partition_id, state, call_ordinal);

CREATE UNIQUE INDEX idx_calls_step_ordinal
  ON calls(step_id, call_ordinal)
  WHERE step_id IS NOT NULL;

CREATE UNIQUE INDEX idx_calls_provider_id
  ON calls(step_id, provider_call_id)
  WHERE provider_call_id IS NOT NULL;

CREATE UNIQUE INDEX idx_calls_direct_request
  ON calls(client_id, client_request_id)
  WHERE client_id IS NOT NULL AND client_request_id IS NOT NULL;

CREATE UNIQUE INDEX idx_one_live_run_per_session
  ON runs(session_id)
  WHERE status IN ('READY', 'RUNNING', 'WAITING');
```

## 11. Message 复制与引用

Store 使用以下规则：

| 操作 | Message | ContextItem | Result | Artifact |
|---|---|---|---|---|
| 同 Agent 追加 | 引用 | 新建 | 引用 | 引用 |
| send 到其他 Agent | 复制正文 | 目标消费时新建 | 不适用 | 不适用 |
| broadcast | 每个目标复制正文 | 目标消费时新建 | 不适用 | 不适用 |
| `fork_context=full` | 复制正文 | 复制关系 | 引用 | 引用 |
| 普通 Fork | 复制正文 | 复制关系 | 引用 | 引用 |
| Include Result | 不复制 | 新建 | 引用 | 引用 |

跨 Agent 复制必须生成新的 `message_id`。系统不得通过修改一个 Message 改变多个 Agent 的 Context。

复制 Message 时，Store 必须同时复制 `body_text` 和 `structured_json`。Assistant Message 的 `structured_json` 保存 Provider-neutral 的有序 `text` 和 `tool_use` part。`tool_use` part 使用 Harness `call_id`，不保存只能由单个 Provider 解释的 transcript。

## 12. Snapshot 与 revision

可编辑对象使用整数 `revision`。修改命令必须比较 `expected_revision`。

Runtime 内部状态转换也必须匹配当前状态和 revision。CAS 失败时，协调器重新读取对象。它不得重复外部动作。

Snapshot 使用一个只读事务读取 Task、Agent、AgentSession、Message、PendingMessage、Run、Step、Partition、Call、ContextItem、Result、Artifact 和 attention。Snapshot Query 可以计算 `subagent_list` 和 Partition 状态。

## 13. Artifact 清理

Result normalizer 必须在写稳定路径前，持有 Artifact Coordinator 锁并把目标路径加入进程内 `pending_artifact_paths`。添加和移除 pending 路径必须使用同一把锁。事务提交、事务回滚或事务前文件处理失败后，创建流程必须在 `finally` 中移除该路径。

维护任务可以删除没有数据库引用的 Artifact 文件。它必须：

1. 取得 Artifact Coordinator 锁。
2. 扫描 `pending_artifact_paths`。
3. 扫描数据库引用。
4. 扫描 Artifact 目录。
5. 使用新的数据库读取重新检查候选文件。
6. 跳过 pending 路径。
7. 删除确认无引用的文件。
8. 释放锁并写结构化日志。

清理任务必须从读取 pending 集合到删除文件一直持有 Artifact Coordinator 锁。创建流程必须先登记 pending 路径，再让文件出现在稳定目录。清理不是业务事务。进程异常退出后，未引用文件会在下次清理中删除。清理失败不得影响正常 Result。

## 14. Migration

```sql
CREATE TABLE schema_migrations (
  owner_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  name TEXT NOT NULL,
  applied_at TEXT NOT NULL,
  PRIMARY KEY (owner_id, version)
) STRICT;
```

`owner_id=core` 表示核心 migration。插件使用稳定插件 ID。

Migration 必须按 owner 和 version 的确定顺序执行。任一 migration 失败时，启动失败。系统不得跳过失败 migration。

v1 核心 API 不提供 Task、Agent、Message、Result 或 Artifact 的物理删除。现有 `RESTRICT` 关系用于阻止插件或维护代码删除仍被引用的对象。
