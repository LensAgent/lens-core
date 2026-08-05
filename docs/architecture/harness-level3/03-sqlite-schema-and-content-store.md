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
CREATE TABLE instance_state (
  singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
  state_revision INTEGER NOT NULL DEFAULT 0 CHECK (state_revision >= 0),
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE collection_revisions (
  collection_key TEXT PRIMARY KEY,
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE tasks (
  task_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  agent_seq_high_water INTEGER NOT NULL DEFAULT 0,
  archived_at TEXT,
  purge_after TEXT,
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

Migration 必须插入唯一 `singleton_id=1` 行。每个客户端可见业务事务必须递增 `instance_state.state_revision`。事务只要改变某个 `Page<T>.items` 的任一 wire 字段、成员、排序或过滤结果，就必须在同一事务中递增对应 `collection_revisions` 行。`collection_key` 使用规范化 Route 集合和 owner ID，例如 `tasks`、`task:<id>:agents`、`agent:<id>:runs`、`agent:<id>:model-attempts`、`run:<id>:steps`、`step:<id>:attempts`、`step:<id>:partitions`、`step:<id>:calls`、`calls` 和 `agent:<id>:context-overrides`。无关集合不得递增。Projection Decision、Provider Cache 诊断、日志和纯读取不得递增这些值。

Store 必须验证 Parent 与 Child 属于同一 Task。Store 必须拒绝 Parent 环。

`is_subagent` 是生成列。`subagent_list` 不是数据库字段。

Task 只有在全部运行对象终态后才能设置 `archived_at`。归档后，Store 必须拒绝新 Message、Run、Step、Call、Context 修改和 Capability 刷新。恢复操作清除 `archived_at` 和 `purge_after`。受控清理只接受已归档 Task。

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
  client_id TEXT,
  client_request_id TEXT,
  client_request_digest TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  CHECK (
    (client_id IS NULL AND client_request_id IS NULL AND client_request_digest IS NULL)
    OR
    (origin = 'user' AND client_id IS NOT NULL
                     AND client_request_id IS NOT NULL
                     AND client_request_digest IS NOT NULL)
  )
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

客户端创建的用户 Message 保存 `client_id`、Idempotency-Key 和请求摘要。`message_ingress_requests` 是响应重放账本。它在 PendingMessage 被消费和删除后仍保存原 `message_id`、`pending_seq` 和 `run_id`。同一客户端和请求键只能绑定同一目标 Agent 与正文。重放相同请求读取该表并返回原结果，不创建第二条 Message。

## 5. Run 与 Step

```sql
CREATE TABLE runs (
  run_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES agent_sessions(session_id) ON DELETE CASCADE,
  retry_of_run_id TEXT UNIQUE REFERENCES runs(run_id) ON DELETE RESTRICT,
  goal_message_ids_json TEXT NOT NULL DEFAULT '[]',
  initial_step_pending INTEGER NOT NULL DEFAULT 0 CHECK (
    initial_step_pending IN (0, 1)
  ),
  tool_continuation_pending INTEGER NOT NULL DEFAULT 0 CHECK (
    tool_continuation_pending IN (0, 1)
  ),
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
  step_ordinal INTEGER NOT NULL CHECK (step_ordinal > 0),
  status TEXT NOT NULL CHECK (
    status IN ('MODEL_STREAMING', 'WAITING_CALLS',
               'COMPLETED', 'FAILED', 'CANCELLED', 'INTERRUPTED')
  ),
  model TEXT NOT NULL,
  model_reasoning_effort TEXT NOT NULL,
  input_message_ids_json TEXT NOT NULL,
  goal_message_ids_json TEXT NOT NULL,
  context_revision_at_start INTEGER NOT NULL,
  context_high_water INTEGER NOT NULL,
  assistant_message_id TEXT REFERENCES messages(message_id) ON DELETE SET NULL,
  reactive_compaction_attempted INTEGER NOT NULL DEFAULT 0 CHECK (
    reactive_compaction_attempted IN (0, 1)
  ),
  attempt_ordinal_high_water INTEGER NOT NULL DEFAULT 0 CHECK (
    attempt_ordinal_high_water >= 0
  ),
  stream_closed INTEGER NOT NULL DEFAULT 0 CHECK (stream_closed IN (0, 1)),
  created_at TEXT NOT NULL,
  stream_closed_at TEXT,
  ended_at TEXT,
  error_code TEXT,
  revision INTEGER NOT NULL DEFAULT 0,
  UNIQUE (run_id, step_ordinal)
) STRICT;

CREATE TABLE message_ingress_requests (
  client_id TEXT NOT NULL,
  client_request_id TEXT NOT NULL,
  request_digest TEXT NOT NULL,
  message_id TEXT NOT NULL UNIQUE REFERENCES messages(message_id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES agent_sessions(session_id) ON DELETE CASCADE,
  pending_seq INTEGER NOT NULL,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (client_id, client_request_id),
  UNIQUE (session_id, pending_seq)
) STRICT;

CREATE TABLE model_attempts (
  attempt_id TEXT PRIMARY KEY,
  attempt_kind TEXT NOT NULL CHECK (
    attempt_kind IN ('agent', 'compaction', 'auto_review')
  ),
  session_id TEXT NOT NULL REFERENCES agent_sessions(session_id) ON DELETE CASCADE,
  step_id TEXT REFERENCES steps(step_id) ON DELETE CASCADE,
  operation_id TEXT,
  operation_purpose TEXT CHECK (
    operation_purpose IS NULL OR operation_purpose IN (
      'manual', 'automatic', 'reactive', 'fork', 'auto_review'
    )
  ),
  operation_run_id TEXT REFERENCES runs(run_id) ON DELETE CASCADE,
  operation_step_id TEXT REFERENCES steps(step_id) ON DELETE CASCADE,
  subject_call_id TEXT REFERENCES calls(call_id) ON DELETE CASCADE,
  attempt_ordinal INTEGER NOT NULL CHECK (attempt_ordinal > 0),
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
  input_digest TEXT NOT NULL,
  context_projection_digest TEXT NOT NULL,
  context_budget_plan_json TEXT NOT NULL,
  schema_manifest_digest TEXT,
  prompt_prefix_manifest_json TEXT NOT NULL,
  provider_cache_json TEXT,
  output_json TEXT,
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
  call_ordinal_high_water INTEGER NOT NULL DEFAULT 0 CHECK (
    call_ordinal_high_water >= 0
  ),
  partition_ordinal_high_water INTEGER NOT NULL DEFAULT 0 CHECK (
    partition_ordinal_high_water >= 0
  ),
  created_at TEXT NOT NULL,
  started_at TEXT,
  ended_at TEXT,
  error_code TEXT,
  revision INTEGER NOT NULL DEFAULT 0,
  UNIQUE (step_id, attempt_ordinal),
  UNIQUE (attempt_kind, operation_id, attempt_ordinal),
  CHECK (
    (attempt_kind = 'agent'
      AND step_id IS NOT NULL
      AND operation_id IS NULL
      AND operation_purpose IS NULL
      AND operation_run_id IS NULL
      AND operation_step_id IS NULL
      AND subject_call_id IS NULL
      AND schema_manifest_digest IS NOT NULL)
    OR
    (attempt_kind = 'compaction'
      AND step_id IS NULL
      AND operation_id IS NOT NULL
      AND operation_purpose IS NOT NULL
      AND operation_purpose IN ('manual', 'automatic', 'reactive', 'fork')
      AND (
        (operation_purpose = 'automatic'
          AND operation_run_id IS NOT NULL
          AND operation_step_id IS NULL)
        OR
        (operation_purpose = 'reactive'
          AND operation_run_id IS NOT NULL
          AND operation_step_id IS NOT NULL)
        OR
        (operation_purpose IN ('manual', 'fork')
          AND operation_run_id IS NULL
          AND operation_step_id IS NULL)
      )
      AND subject_call_id IS NULL
      AND schema_manifest_digest IS NULL)
    OR
    (attempt_kind = 'auto_review'
      AND step_id IS NULL
      AND operation_id IS NOT NULL
      AND operation_purpose IS NOT NULL
      AND operation_purpose = 'auto_review'
      AND operation_run_id IS NULL
      AND operation_step_id IS NULL
      AND subject_call_id IS NOT NULL
      AND schema_manifest_digest IS NULL)
  ),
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

`runs.goal_message_ids_json` 按消费顺序累计该 Run 已消费的 PendingMessage。`steps.goal_message_ids_json` 保存 `BeginStep` 时的固定副本。`steps.input_message_ids_json` 只保存本 Step 新消费的 Message。`initial_step_pending=1` 表示 Subagent 需要从初始或复制 Context 开始首个 Step。`tool_continuation_pending=1` 表示已 Yield 的 Tool Result 还需要下一次模型请求。`BeginStep` 必须原子清除两个标记。Automatic Compaction 失败和显式 Run retry 必须保留或复制这些字段。

`message_ingress_requests` 必须与同一事务创建或复用的 Message、Pending sequence 和 Run 一致。Store 处理重放时只读取该表，不依赖 `pending_messages` 行仍然存在。

Step 保存逻辑轮次开始时的 Context revision、ordinal 高水位和本次消费的有序 Message ID。Reactive Compaction 不覆盖这些字段。每次 Provider 请求创建新的 ModelAttempt。`kind=agent` Attempt 绑定 Step。`kind=compaction` Attempt 通过 `operation_id` 绑定一次 Compaction，并用 `operation_purpose` 区分触发路径。Automatic 和 Reactive Compaction 通过 `operation_run_id` 绑定 Run。Reactive Compaction 还通过 `operation_step_id` 绑定原 Step。`kind=auto_review` Attempt 通过 `subject_call_id` 绑定一个 Call。Store 必须验证所有 owner 属于同一 AgentSession，并验证 `subject_call_id` 指向 LLM-owned Call。

`prompt_prefix_manifest_json` 只保存有序段 metadata、digest 和缓存资格，不保存完整 Prompt。只有 `kind=agent` Attempt 可以拥有 `attempt_capability_schemas`。Compaction 和 Auto Review 不取得 Capability Definition，也不解析 Tool block。Provider Adapter 只在确认 usage 可靠时写入 ModelAttempt 的三个 `provider_*_tokens` 字段。三个字段必须同时为空或同时有值。

Step 不保存可变 `current_attempt_id` 指针。当前活动 Agent Attempt 是该 Step 唯一的 `PREPARED` 或 `STREAMING` 行。每个 Compaction 或 Auto Review operation 也最多有一个活动 Attempt。没有非终态 Attempt 时，最高 `attempt_ordinal` 只用于历史和下一 ordinal 计算，不能被当作仍在执行。

## 6. Call 分区

```sql
CREATE TABLE call_partitions (
  partition_id TEXT PRIMARY KEY,
  step_id TEXT NOT NULL REFERENCES steps(step_id) ON DELETE CASCADE,
  attempt_id TEXT NOT NULL REFERENCES model_attempts(attempt_id) ON DELETE CASCADE,
  partition_ordinal INTEGER NOT NULL CHECK (partition_ordinal > 0),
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
    state IN ('WAITING_REVIEW', 'WAITING_USER', 'QUEUED',
              'EXECUTING', 'COMPLETED', 'YIELDED')
  ),
  review_decision TEXT CHECK (
    review_decision IS NULL OR review_decision IN ('approve', 'escalate')
  ),
  review_input_digest TEXT,
  review_reason TEXT,
  review_error_code TEXT,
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
  UNIQUE (attempt_id, call_ordinal, provider_call_id, call_id),
  CHECK (call_ordinal IS NULL OR call_ordinal > 0),
  CHECK (
    (state IN ('WAITING_REVIEW', 'WAITING_USER', 'QUEUED', 'EXECUTING')
      AND outcome IS NULL)
    OR
    (state IN ('COMPLETED', 'YIELDED') AND outcome IS NOT NULL)
  ),
  CHECK (
    (source = 'llm' AND step_id IS NOT NULL
                    AND attempt_id IS NOT NULL
                    AND partition_id IS NOT NULL
                    AND call_ordinal IS NOT NULL
                    AND provider_call_id IS NOT NULL
                    AND length(provider_call_id) > 0
                    AND client_id IS NULL
                    AND client_request_id IS NULL
                    AND client_request_digest IS NULL)
    OR
    (source = 'user' AND step_id IS NULL
                      AND attempt_id IS NULL
                      AND partition_id IS NULL
                      AND call_ordinal IS NULL
                      AND provider_call_id IS NULL
                      AND client_id IS NOT NULL
                      AND client_request_id IS NOT NULL
                      AND client_request_digest IS NOT NULL)
  ),
  CHECK (
    (capability_id IS NOT NULL AND capability_definition_digest IS NOT NULL)
    OR
    (source = 'llm' AND error_code IS NOT NULL)
  ),
  CHECK (
    (policy_value = 'auto_approve'
      AND source = 'llm'
      AND review_input_digest IS NOT NULL
      AND (
        (state = 'WAITING_REVIEW'
          AND review_decision IS NULL
          AND review_reason IS NULL
          AND review_error_code IS NULL)
        OR
        (state <> 'WAITING_REVIEW'
          AND review_decision IS NOT NULL
          AND (review_decision <> 'approve' OR review_error_code IS NULL))
        OR
        (state IN ('COMPLETED', 'YIELDED')
          AND outcome = 'cancelled'
          AND review_decision IS NULL
          AND review_reason IS NULL
          AND review_error_code IS NULL)
      ))
    OR
    ((policy_value IS NULL OR policy_value <> 'auto_approve')
      AND state <> 'WAITING_REVIEW'
      AND review_input_digest IS NULL
      AND review_decision IS NULL
      AND review_reason IS NULL
      AND review_error_code IS NULL)
  ),
  CHECK (source = 'llm' OR state <> 'YIELDED')
) STRICT;

CREATE TABLE attempt_tool_ordinals (
  attempt_id TEXT NOT NULL REFERENCES model_attempts(attempt_id) ON DELETE CASCADE,
  tool_ordinal INTEGER NOT NULL CHECK (tool_ordinal > 0),
  provider_call_id TEXT NOT NULL,
  disposition TEXT NOT NULL CHECK (disposition IN ('call', 'incomplete')),
  call_id TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (attempt_id, tool_ordinal),
  UNIQUE (attempt_id, provider_call_id),
  UNIQUE (call_id),
  FOREIGN KEY (attempt_id, tool_ordinal, provider_call_id, call_id)
    REFERENCES calls(attempt_id, call_ordinal, provider_call_id, call_id)
    ON DELETE CASCADE,
  CHECK (
    (disposition = 'call' AND call_id IS NOT NULL)
    OR
    (disposition = 'incomplete' AND call_id IS NULL)
  )
) STRICT;
```

`concurrency_json` 保存分析结果、规范化资源键、读集合、写集合和降级原因。它不保存业务正文。

Store 必须验证 LLM-owned Call、Partition、`kind=agent` ModelAttempt 和 Step 属于同一链。`call_ordinal` 等于 Provider Adapter 提供的 Tool ordinal。`call_ordinal`、`partition_ordinal` 和 `provider_call_id` 都在 Attempt 内唯一。Direct Call 的 `attempt_id`、`step_id` 和 `partition_id` 都为空。

Store 在插入 LLM-owned Call 和 Tool ordinal 账本前必须重新验证 `provider_call_id`：非空、UTF-8 不超过 4096 byte，且不含 ASCII control。该检查是 Provider Adapter 边界验证后的防御性合同。失败时整个 Store Command 拒绝，不得部分写入；Runtime 按 `MODEL_TOOL_BLOCK_INVALID` 终结当前流。无效 ID 不写 `disposition=incomplete`。

`attempt_tool_ordinals` 保存 Provider Tool choice 顺序账本。完整 block 和 Call 在同一事务中写 `disposition=call`。复合外键保证账本的 Attempt、ordinal、Provider Call ID 和 Harness Call ID 指向同一 Call。流结束时确认不完整的 block 写 `disposition=incomplete`，但不创建 Call。复合外键因 `call_id=NULL` 不检查该行。两种 disposition 都连续推进 `call_ordinal_high_water`。后续完整 block 只有在所有更小 ordinal 已写入账本后才能提交。

`policy_value=auto_approve` 的有效 LLM-owned Call 初始状态必须为 `WAITING_REVIEW`，并保存 `review_input_digest`。同一创建事务必须插入第一个 `kind=auto_review` ModelAttempt。Auto Review 明确批准时，Store 写 `review_decision=approve` 并把 Call 改为 `QUEUED`。其他 Review 终结写 `review_decision=escalate` 和可选 `review_error_code`，再把 Call 改为 `WAITING_USER`。如果 Call、Run、shutdown 或 Recovery 在 Review 产生结果前取消 Call，三个 Review 结果字段保持 `null`；`outcome=cancelled` 已表达外部终结原因。

Direct Call 的 `client_request_digest` 使用版本化 wire 规范化规则覆盖 Capability selector 和原始 JSON arguments。它不依赖当前 Registry、Definition 或参数 Schema。Store 使用它在解析 Capability 前判断同一请求键是否绑定相同内容。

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

Override 不能替换来源外键或修改原 Message、Result、Artifact、Call。Server 对 selector 覆盖的每个 provider-neutral 来源原子计算 `fact_digest = "sha256:" + lowercase_hex(sha256(utf8(JCS({version:'context-override-fact-v1', kind, fact}))))`。`fact` 包含该原子的完整模型可见事实，不包含 Override。Server 再按模型输入顺序计算 `source_digest = "sha256:" + lowercase_hex(sha256(utf8(JCS({version:'context-override-source-v1', session_id, turn_group_id, target_kind, target_key, fact_digests}))))`。Builder 使用该摘要检测错配。错配时不应用 Override，并返回冲突诊断。Fork 或 Compaction 复制并映射 Override 时，Store 必须使用新 Session、selector 和映射后的来源事实重算 `source_digest`。创建、更新或删除 Override 都递增 Session Context revision。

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

CREATE INDEX idx_tasks_archive
  ON tasks(archived_at, updated_at, task_id);

CREATE INDEX idx_pending_session_seq
  ON pending_messages(session_id, pending_seq);

CREATE INDEX idx_context_session_ordinal
  ON context_items(session_id, ordinal DESC);

CREATE UNIQUE INDEX idx_messages_client_request
  ON messages(client_id, client_request_id)
  WHERE client_id IS NOT NULL AND client_request_id IS NOT NULL;

CREATE INDEX idx_context_group
  ON context_items(turn_group_id, turn_group_ordinal);

CREATE INDEX idx_steps_run_status
  ON steps(run_id, status);

CREATE INDEX idx_attempts_step_order
  ON model_attempts(step_id, attempt_ordinal);

CREATE INDEX idx_attempts_operation_order
  ON model_attempts(attempt_kind, operation_id, attempt_ordinal);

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
  WHERE attempt_kind = 'agent'
    AND status IN ('PREPARED', 'STREAMING');

CREATE UNIQUE INDEX idx_one_live_attempt_per_operation
  ON model_attempts(attempt_kind, operation_id)
  WHERE operation_id IS NOT NULL
    AND status IN ('PREPARED', 'STREAMING');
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

## 12. Runtime Snapshot、历史分页与 revision

可编辑对象使用整数 `revision`。修改命令必须比较 `expected_revision`。

Runtime 内部状态转换也必须匹配当前状态和 revision。CAS 失败时，协调器重新读取对象。它不得重复外部动作。

每个客户端可见业务事务必须递增 `instance_state.state_revision`。Runtime Snapshot 在一个只读事务中读取该值和有界运行状态。它只读取未归档 Task、Agent 摘要、Session revision/高水位、PendingMessage、非终态 Run、当前 Step、关联 Attempt/Partition/Call、attention 和 Capability 摘要。Snapshot Query 可以计算 `subagent_list`、Capability Catalog 和 Partition 状态。

终态历史通过 keyset pagination Route 读取。opaque cursor 至少绑定 Route、过滤条件摘要、稳定排序键和集合 revision。归档 Task 的历史集合不可变，可以跨页复用 cursor。Agent Context 使用 `context_revision`。其他活动 SQLite 集合使用对应 `collection_revisions` 行。同一集合任一返回 item 的 wire 表示、成员、排序或过滤结果变化时，旧 cursor 失效并返回 `PAGE_REVISION_CONFLICT`。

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

## 14. Task 归档与受控清理

`ArchiveTask` 必须验证 Task 中没有非终态 Run、Step、ModelAttempt 或 Call。事务设置 `archived_at`、可选 `purge_after` 和新 revision，并递增 `state_revision`。

`RestoreTask` 必须验证 Task 尚未开始清理。事务清除 `archived_at` 和 `purge_after`，递增 Task revision 和 `state_revision`。

`PurgeArchivedTask` 必须：

1. 验证 Task 已归档。
2. 验证 `expected_revision`。
3. 验证没有非终态对象。
4. 验证没有 Task 外 ContextItem 引用该 Task 产生的 Result 或 Artifact。
5. 验证没有 `pending_artifact_paths` 指向候选 Artifact。
6. 在删除前固定由该 Task Call 产生且删除后不再引用的 Artifact metadata 和文件路径。
7. 在一个事务中按下述叶到根顺序删除 Task 图。
8. 递增 `state_revision` 和仍存在的受影响集合 revision。
9. 提交后删除候选 Artifact 文件。

步骤 7 必须使用以下顺序。实现不得依赖 `DELETE FROM tasks` 自动级联：

1. 删除 Task Session 下的 Projection Decision、Side-Effect Ledger、ContextOverride、ContextItem 和 TurnGroup。先删除 ContextItem，才能释放它对 Message、Result 和 Artifact 的 `RESTRICT` 引用。
2. 删除 Task Step 下的 Tool ordinal 账本和 Call。Call 删除会删除 Result，并级联删除其 Auto Review Attempt。外部 Task ContextItem 已在事务内重新检查，因此不能被该级联静默删除。
3. 删除剩余 Partition、ModelAttempt 和 Step。
4. 按 `retry_of_run_id` 从叶到根删除 Run。
5. 删除 Message ingress 账本、PendingMessage 和 Message。
6. 删除 Agent 的 Loaded、Assigned 和 Session 行。
7. 按 `parent_agent_id` 从叶到根删除 Agent。
8. 删除不再被 ContextItem 引用的候选 Artifact metadata。
9. 删除该 Task 所有 owner-scoped `collection_revisions` 行，并递增 `tasks`、`calls` 等仍存在的受影响全局集合 revision。
10. 最后删除 Task 行。

任一引用检查失败时，Command 返回 `PURGE_REFERENCE_CONFLICT`，并且不得部分删除。Artifact 文件删除失败时，数据库清理保持已提交。后续 Artifact 清理任务重试文件删除。

## 15. Migration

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

Migration 必须按 owner 和 version 的确定顺序执行。任一 migration 失败时，业务启动失败，系统不得跳过失败 migration。如果 01 分册定义的 health-only listener 已经绑定，进程必须保持 health-only，且 `/health/ready` 返回 `503 MIGRATION_FAILED`；Scheduler 和业务 ingress 不得启动。

核心 API 只允许通过 `PurgeArchivedTask` 执行物理删除。其他 Task、Agent、Message、Result 或 Artifact 删除请求必须拒绝。现有 `RESTRICT` 关系用于阻止删除仍被引用的对象。
