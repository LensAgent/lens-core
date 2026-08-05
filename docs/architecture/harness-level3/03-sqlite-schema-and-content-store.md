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
  reactive_compaction_attempted INTEGER NOT NULL DEFAULT 0 CHECK (
    reactive_compaction_attempted IN (0, 1)
  ),
  attempt_ordinal_high_water INTEGER NOT NULL DEFAULT 0,
  stream_closed INTEGER NOT NULL DEFAULT 0 CHECK (stream_closed IN (0, 1)),
  created_at TEXT NOT NULL,
  stream_closed_at TEXT,
  ended_at TEXT,
  error_code TEXT,
  revision INTEGER NOT NULL DEFAULT 0,
  UNIQUE (run_id, step_ordinal)
) STRICT;

CREATE TABLE model_attempts (
  attempt_id TEXT PRIMARY KEY,
  step_id TEXT NOT NULL REFERENCES steps(step_id) ON DELETE CASCADE,
  attempt_ordinal INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (
    status IN ('PREPARED', 'STREAMING', 'COMPLETED',
               'FAILED', 'CANCELLED', 'INTERRUPTED')
  ),
  reason TEXT NOT NULL CHECK (
    reason IN ('initial', 'provider_retry', 'fallback', 'reactive_compaction')
  ),
  provider_id TEXT NOT NULL,
  model TEXT NOT NULL,
  model_reasoning_effort TEXT NOT NULL,
  context_revision INTEGER NOT NULL,
  context_high_water INTEGER NOT NULL,
  context_projection_digest TEXT NOT NULL,
  context_budget_plan_json TEXT NOT NULL,
  schema_manifest_digest TEXT NOT NULL,
  prompt_prefix_manifest_json TEXT NOT NULL,
  provider_cache_json TEXT,
  provider_input_tokens INTEGER CHECK (
    provider_input_tokens IS NULL OR provider_input_tokens >= 0
  ),
  provider_output_tokens INTEGER CHECK (
    provider_output_tokens IS NULL OR provider_output_tokens >= 0
  ),
  provider_context_window_tokens INTEGER CHECK (
    provider_context_window_tokens IS NULL
    OR provider_context_window_tokens > 0
  ),
  content_started_at TEXT,
  call_ordinal_high_water INTEGER NOT NULL DEFAULT 0,
  partition_ordinal_high_water INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  started_at TEXT,
  ended_at TEXT,
  error_code TEXT,
  revision INTEGER NOT NULL DEFAULT 0,
  UNIQUE (step_id, attempt_ordinal),
  CHECK (
    (provider_input_tokens IS NULL
      AND provider_output_tokens IS NULL
      AND provider_context_window_tokens IS NULL)
    OR
    (provider_input_tokens IS NOT NULL
      AND provider_output_tokens IS NOT NULL
      AND provider_context_window_tokens IS NOT NULL)
  )
) STRICT;

CREATE TABLE attempt_capability_schemas (
  attempt_id TEXT NOT NULL REFERENCES model_attempts(attempt_id) ON DELETE CASCADE,
  schema_ordinal INTEGER NOT NULL,
  capability_id TEXT NOT NULL,
  definition_digest TEXT NOT NULL,
  definition_json TEXT NOT NULL,
  PRIMARY KEY (attempt_id, capability_id),
  UNIQUE (attempt_id, schema_ordinal)
) STRICT;
```

Step 保存逻辑轮次开始时的 Context revision 和 ordinal 高水位。Reactive Compaction 不覆盖这些字段。每次 Provider 请求创建新的 ModelAttempt，并保存该次请求实际使用的 revision、高水位、投影摘要、预算、Schema Manifest 和 Prefix Manifest。

`prompt_prefix_manifest_json` 只保存有序段 metadata、digest 和缓存资格，不保存完整 Prompt。`attempt_capability_schemas` 保存实际发送的 Definition 快照，但不授权执行 Assignment 外 Capability。Provider Adapter 只在确认 usage 可靠时写入 ModelAttempt 的三个 `provider_*_tokens` 字段。三个字段必须同时为空或同时有值。

Step 不保存可变 `current_attempt_id` 指针。当前活动 Attempt 是该 Step 唯一的 `PREPARED` 或 `STREAMING` 行；`idx_one_live_attempt_per_step` 强制唯一。没有非终态 Attempt 时，最高 `attempt_ordinal` 只用于历史和下一 ordinal 计算，不能被当作仍在执行。

## 6. Call 分区

```sql
CREATE TABLE call_partitions (
  partition_id TEXT PRIMARY KEY,
  step_id TEXT NOT NULL REFERENCES steps(step_id) ON DELETE CASCADE,
  attempt_id TEXT NOT NULL REFERENCES model_attempts(attempt_id) ON DELETE CASCADE,
  partition_ordinal INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('parallel', 'serial')),
  is_closed INTEGER NOT NULL DEFAULT 0 CHECK (is_closed IN (0, 1)),
  started_at TEXT,
  completed_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (attempt_id, partition_ordinal)
) STRICT;

CREATE TABLE calls (
  call_id TEXT PRIMARY KEY,
  step_id TEXT REFERENCES steps(step_id) ON DELETE CASCADE,
  attempt_id TEXT REFERENCES model_attempts(attempt_id) ON DELETE CASCADE,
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
                    AND attempt_id IS NOT NULL
                    AND partition_id IS NOT NULL
                    AND call_ordinal IS NOT NULL
                    AND client_id IS NULL
                    AND client_request_id IS NULL
                    AND client_request_digest IS NULL)
    OR
    (source = 'user' AND step_id IS NULL
                      AND attempt_id IS NULL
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

Store 必须验证 LLM-owned Call、Partition、ModelAttempt 和 Step 属于同一链。`call_ordinal`、`partition_ordinal` 和 `provider_call_id` 都在 Attempt 内唯一。Direct Call 的 `attempt_id`、`step_id` 和 `partition_id` 都为空。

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
CREATE TABLE context_turn_groups (
  turn_group_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES agent_sessions(session_id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (
    kind IN ('singleton', 'assistant_turn', 'compaction', 'side_effect_ledger')
  ),
  state TEXT NOT NULL CHECK (state IN ('OPEN', 'COMPLETE', 'ABORTED')),
  created_at TEXT NOT NULL,
  completed_at TEXT,
  revision INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE TABLE context_items (
  context_item_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES agent_sessions(session_id) ON DELETE CASCADE,
  turn_group_id TEXT NOT NULL REFERENCES context_turn_groups(turn_group_id) ON DELETE CASCADE,
  turn_group_ordinal INTEGER NOT NULL,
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
  UNIQUE (turn_group_id, turn_group_ordinal),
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

CREATE TABLE context_overrides (
  context_override_id TEXT PRIMARY KEY,
  turn_group_id TEXT NOT NULL REFERENCES context_turn_groups(turn_group_id) ON DELETE CASCADE,
  target_kind TEXT NOT NULL CHECK (
    target_kind IN ('turn_group', 'context_item', 'message_part', 'call')
  ),
  target_key TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('replace', 'append_note')),
  body_text TEXT NOT NULL,
  source_digest TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  UNIQUE (turn_group_id, target_kind, target_key)
) STRICT;

CREATE TABLE attempt_side_effect_ledgers (
  attempt_id TEXT PRIMARY KEY REFERENCES model_attempts(attempt_id) ON DELETE CASCADE,
  step_id TEXT NOT NULL REFERENCES steps(step_id) ON DELETE CASCADE,
  message_id TEXT NOT NULL UNIQUE REFERENCES messages(message_id) ON DELETE RESTRICT,
  turn_group_id TEXT NOT NULL UNIQUE REFERENCES context_turn_groups(turn_group_id) ON DELETE RESTRICT,
  context_item_id TEXT NOT NULL UNIQUE REFERENCES context_items(context_item_id) ON DELETE RESTRICT,
  termination_kind TEXT NOT NULL CHECK (
    termination_kind IN ('failed', 'cancelled', 'interrupted')
  ),
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE projection_decisions (
  anchor_context_item_id TEXT NOT NULL REFERENCES context_items(context_item_id) ON DELETE CASCADE,
  stage TEXT NOT NULL CHECK (
    stage IN ('tool_result_budget', 'snip', 'microcompact', 'context_collapse')
  ),
  decision_key TEXT NOT NULL,
  source_set_digest TEXT NOT NULL,
  override_set_digest TEXT,
  tokenizer_id TEXT NOT NULL,
  stage_version TEXT NOT NULL,
  config_digest TEXT NOT NULL,
  decision_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (anchor_context_item_id, stage, decision_key)
) STRICT;
```

Store 使用 `context_ordinal_high_water` 分配追加 ordinal。每次追加、编辑、Override、可见性修改、重排或 Compaction 都必须递增 `context_revision`。重排可以重新编号未锁定范围。重排必须在一个事务中先移动到临时 ordinal，再写最终 ordinal。

每个 ContextItem 必须属于一个 TurnGroup。普通 Message、Artifact 和 Compaction 可以使用单项 Group；一个 Assistant response、其全部 `tool_use` part 和 Result 使用同一个 `assistant_turn` Group。Store 只能在 Group 为 `COMPLETE` 后写入可供 Context Build 使用的 ContextItem，并允许编辑、Override、可见性、重排、Compaction 或 Fork。模型流结束但 Result 尚未齐全时可以保留不含 ContextItem 的 `OPEN` Group；失败、取消或 Recovery 把它设为 `ABORTED`。Store 必须对完整 Group 原子执行可见性和重排。Group 内 ContextItem 必须在全局 ordinal 中连续。

Store 必须验证 `context_turn_groups.session_id = context_items.session_id`，并验证 Group 中所有 Message 属于该 Session 的 Agent。Result 和 Artifact 仍可按跨 Agent 引用规则来自其他 Agent。

`context_overrides` 只保存模型可见替代正文或追加注释。`target_key` 的解释由 `target_kind` 决定：`turn_group` 使用 Group ID，`context_item` 使用 ContextItem ID，`message_part` 使用 Assistant Provider-neutral `part_id`，`call` 使用 Harness `call_id`。`call` selector 覆盖对应 `tool_use` part、Result 和该 Tool turn 的 Artifact 引用；`message_part` 只覆盖所选 part。Store 必须验证 selector 位于 `turn_group_id` 指定的 Group，并把 selector 覆盖的 provider-neutral 来源原子集合算出。新 Override 与同 Group 中既有 Override 的来源集合相交时返回 `CONTEXT_OVERRIDE_OVERLAP`；系统不定义隐含优先级。

Override 不能替换来源外键或修改原 Message、Result、Artifact、Call。Builder 使用目标来源集合的稳定 `source_digest` 检测错配；错配时不应用 Override，并返回冲突诊断。创建、更新或删除 Override 都递增 Session Context revision。

`attempt_side_effect_ledgers.attempt_id` 是幂等键。Store 必须验证 `step_id` 是该 Attempt 的所属 Step，且 `context_item_id` 把 Ledger Message 作为可见单项 ContextItem 放入该 Session。失败、取消或 Recovery 重复请求创建 Ledger 时返回已有记录，不得追加第二个 Ledger Message、TurnGroup 或 ContextItem。

`projection_decisions` 是可删除的性能与稳定性记录，不是 ContextItem 或业务状态。`anchor_context_item_id` 只用于归属和删除；`decision_key` 是同一 anchor 和 stage 内由 Builder 稳定生成的投影单元键，例如 `part:<part_id>`、`call:<call_id>` 或折叠范围键。`source_set_digest` 与 `override_set_digest` 必须覆盖该 Decision 的全部有序依赖项。只有键、所有摘要和版本字段匹配时才能复用。`ResetProjectionDecisions` 删除目标范围内的行并递增 Context revision，使下一次 ModelAttempt 重新物化投影。

`kind=compaction` 使用 Message 保存压缩正文。数据库不保存独立 Compaction 表或当前 Compaction 指针。

Compaction Message 的 `structured_json` 至少保存：

- 固定类型 `compaction` 和格式版本。
- 触发原因 `manual|automatic|reactive|fork`。
- 源 Session、Context revision 和高水位。
- 被总结前缀与 Preserved Segment 的源 ordinal 范围和 TurnGroup ID。
- 已应用 ContextOverride、Projection、Provider tokenizer 和 Builder Hook 输出摘要。
- Compaction Provider、模型和配置摘要。

该元数据用于诊断和 CAS。手动 `compact_before(pivot)` 还保存 pivot TurnGroup ID。它不建立独立 Compaction 状态机，也不允许 Context Builder 跳过最近 Compaction 边界。

Store 从全部 ContextItem 中查询 ordinal 最大的 `kind=compaction`，不能先按 `visible` 过滤。该 Compaction 必须保持可见。它之前的范围在当前 Session 中锁定。Context Builder 只在确定边界后过滤范围内的不可见项。

## 9. Agent Capability 分配与加载

```sql
CREATE TABLE agent_assigned_capabilities (
  agent_id TEXT NOT NULL REFERENCES agents(agent_id) ON DELETE CASCADE,
  capability_id TEXT NOT NULL,
  definition_version TEXT NOT NULL,
  definition_json TEXT NOT NULL,
  definition_digest TEXT NOT NULL,
  catalog_entry_json TEXT NOT NULL,
  load_mode TEXT NOT NULL CHECK (load_mode IN ('eager', 'deferred')),
  assigned_by TEXT NOT NULL,
  assigned_at TEXT NOT NULL,
  PRIMARY KEY (agent_id, capability_id),
  UNIQUE (agent_id, capability_id, definition_digest)
) STRICT;

CREATE TABLE agent_loaded_capabilities (
  agent_id TEXT NOT NULL,
  capability_id TEXT NOT NULL,
  definition_digest TEXT NOT NULL,
  loaded_by TEXT NOT NULL CHECK (
    loaded_by IN ('eager', 'capability_search', 'user', 'parent_copy')
  ),
  loaded_at TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (agent_id, capability_id),
  FOREIGN KEY (agent_id, capability_id, definition_digest)
    REFERENCES agent_assigned_capabilities(
      agent_id, capability_id, definition_digest
    )
    ON DELETE CASCADE
) STRICT;
```

`agent_assigned_capabilities` 是用户刷新后固定的 Assignment。`catalog_entry_json` 是确定性轻量描述，不能包含完整 Skill 正文或 Callable Schema。`agent_loaded_capabilities` 只能引用 Assignment，并记录加载来源。`capability_search` 必须是 eager、已分配且已加载的核心 Capability。

配置或 Registry 变化不得自动修改 Assigned 或 Loaded 行。用户只能在 Agent 没有非终态 Run 时刷新 Assignment；同一事务删除不再匹配的 Loaded 行，并加载新 Assignment 中的 eager Capability。Deferred Capability 加载只插入 Loaded 行，不修改 Assignment。正在执行的 ModelAttempt 使用自己的 `attempt_capability_schemas`，不重新读取 Loaded 集合。

Call 创建时从对应 Attempt Schema 行复制 `capability_id` 和 `definition_digest`。如果对应 Adapter 已不可用，Call 失败。创建 ModelAttempt 时，Store 必须相对于事务中读取的 Assigned/Loaded 集合验证 `AttemptSchemaManifest ⊆ LoadedCapabilities ⊆ AssignedCapabilities`。历史 Attempt Schema 是独立快照；后续卸载或刷新不得改写它，也不要求它仍是当前集合的子集。

## 10. 索引

```sql
CREATE INDEX idx_agents_task_parent
  ON agents(task_id, parent_agent_id, created_seq);

CREATE INDEX idx_pending_session_seq
  ON pending_messages(session_id, pending_seq);

CREATE INDEX idx_context_session_ordinal
  ON context_items(session_id, ordinal DESC);

CREATE INDEX idx_context_group
  ON context_items(turn_group_id, turn_group_ordinal);

CREATE INDEX idx_steps_run_status
  ON steps(run_id, status);

CREATE INDEX idx_attempts_step_order
  ON model_attempts(step_id, attempt_ordinal);

CREATE INDEX idx_partitions_step_order
  ON call_partitions(attempt_id, partition_ordinal);

CREATE INDEX idx_calls_partition_state
  ON calls(partition_id, state, call_ordinal);

CREATE UNIQUE INDEX idx_calls_attempt_ordinal
  ON calls(attempt_id, call_ordinal)
  WHERE attempt_id IS NOT NULL;

CREATE UNIQUE INDEX idx_calls_provider_id
  ON calls(attempt_id, provider_call_id)
  WHERE provider_call_id IS NOT NULL;

CREATE UNIQUE INDEX idx_calls_direct_request
  ON calls(client_id, client_request_id)
  WHERE client_id IS NOT NULL AND client_request_id IS NOT NULL;

CREATE UNIQUE INDEX idx_one_live_run_per_session
  ON runs(session_id)
  WHERE status IN ('READY', 'RUNNING', 'WAITING');

CREATE UNIQUE INDEX idx_one_live_attempt_per_step
  ON model_attempts(step_id)
  WHERE status IN ('PREPARED', 'STREAMING');
```

## 11. Message 复制与引用

Store 使用以下规则：

| 操作 | Message | ContextItem / TurnGroup | ContextOverride | Result / Artifact |
|---|---|---|---|---|
| 同 Agent 追加 | 引用 | 新建 | 不适用 | 引用 |
| send 到其他 Agent | 复制正文 | 目标消费时新建 | 不适用 | 不适用 |
| broadcast | 每个目标复制正文 | 目标消费时新建 | 不适用 | 不适用 |
| `fork_context=full` | 复制正文 | 复制关系和 Group | 映射并复制正文 | 引用 |
| 完整 Compaction 的 Preserved Segment | 复制正文 | 复制关系和 Group | 映射并复制正文 | 引用 |
| `fork_context=compact` | 复制可选 Compaction 和 Preserved Segment 正文 | 复制关系和 Group | 映射并复制正文 | 引用 |
| 普通 Fork | 复制正文 | 复制关系和 Group | 映射并复制正文 | 引用 |
| Include Result | 不复制 | 新建单项 Group | 不适用 | 引用 |

跨 Agent 复制必须生成新的 `message_id`。系统不得通过修改一个 Message 改变多个 Agent 的 Context。

复制 Message 时，Store 必须同时复制 `body_text` 和 `structured_json`。Assistant Message 的 `structured_json` 保存 Provider-neutral 的有序 `text`、`thinking` 和 `tool_use` part。每个 part 使用在 Message 内唯一且复制时保持稳定的 `part_id`；`tool_use` part 还使用 Harness `call_id`，不保存只能由单个 Provider 解释的 transcript。

Store 提交完整 Compaction 时，先追加 Compaction Message、TurnGroup 和 ContextItem，再按源 ordinal 复制 Preserved Segment。Message、已有 Compaction、TurnGroup 和 ContextOverride 必须取得新的 ID；Override 的 Group 与 ContextItem selector 映射到新 ID，`part_id` 和被复制 Tool turn 中的 `call_id` selector 保持稳定。Result 和 Artifact ContextItem 继续引用原记录或原文件。整个追加操作必须位于一个事务中。

## 12. Snapshot 与 revision

可编辑对象使用整数 `revision`。修改命令必须比较 `expected_revision`。

Runtime 内部状态转换也必须匹配当前状态和 revision。CAS 失败时，协调器重新读取对象。它不得重复外部动作。

Snapshot 使用一个只读事务读取 Task、Agent、AgentSession、Message、PendingMessage、Run、Step、ModelAttempt、Attempt Schema、Side-Effect Ledger、Partition、Call、TurnGroup、ContextItem、ContextOverride、Result、Artifact、Capability Assignment/Loaded 状态和 attention。标准 ModelAttempt Snapshot 包含缓存状态与 token usage 摘要；Projection Decision、逐段 Prefix 和详细缓存诊断只在请求诊断视图时读取。Snapshot Query 可以计算 `subagent_list`、Capability Catalog 和 Partition 状态。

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
