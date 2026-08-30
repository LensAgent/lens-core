<!-- Hallmark · pre-emit critique: P5 H5 E5 S5 R4 V4 -->

# 03 SQLite 与数据存储

状态：设计参考，不是当前执行基线。实际执行行为以项目源码、migration、配置、脚本和可复核运行结果为准。

本册定义 SQLite Canonical State 所有权、核心 DDL、索引、Message 复制、Result 引用和 Artifact 文件。

本册前半部分保留 version 1 至 version 6 的 DDL 兼容列和约束名称，以说明现有数据库如何无损升级。Migration 007 增加并 backfill lifecycle projection；migration 008 起 canonical 字段成为唯一写入与查询权威：Run、Step、ModelAttempt 使用 `state`/`outcome`，Call 使用 `lifecycle_state`/`wait_reason`/`outcome`，并用 `yielded_at` 表示 Result 是否已经交付。旧 `status`、旧 Call `state`、`WAITING_REVIEW`、`WAITING_USER`、`EXECUTING`、`COMPLETED` 和 `YIELDED` 只作为物理 compatibility shadow 或旧 CHECK 的输入保留。

## 1. 数据库所有权

Store Actor 持有唯一写连接。业务模块只能提交 Store Command。业务模块不得：

- 导入 SQLite Driver。
- 执行任意 SQL。
- 持有 transaction callback。
- 在事务内调用模型、Worker、配置解析器或 Compaction。

Snapshot 使用独立只读连接。Snapshot 必须在一个只读事务中完成。

SQLite 已提交 Canonical State 是唯一业务事实源。数据库不保存 Event Store，也不从 RuntimeEvent、日志、Cache Plan、Provider-visible fingerprint 或 Provider cache usage 重建业务状态。

默认使用 SQLite/WAL、单一 Store Actor、短事务和现有分页索引。可选 `persistence.eventLog` 在 Store transaction 成功提交后追加 hash-chained JSONL SQL record；该文件是派生兼容层，不进入 Store transaction，写入失败只记录诊断。启动只读取日志尾部 digest，完整 hash chain 由 `pnpm run storage:rebuild` 的日志读取阶段校验。Event Log 含有 SQL 参数正文，必须按敏感本地数据保护，默认关闭。`storage:rebuild` 在新 SQLite migration 基线上重放完整日志，适用于迁移期 projection/replay；日志必须覆盖目标状态的完整生命周期，不能用来替代缺失的历史数据库快照。可选 `persistence.contentStore.mode=content_addressed` 使用 `sha256/<prefix>/<digest>` 路径共享相同 Artifact bytes；Store 仍保存每个 Artifact 元数据和引用，清理只删除不再被任何 Artifact row 引用的路径。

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

CREATE TABLE projects (
  project_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  root TEXT NOT NULL,
  archived_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0 CHECK (
    revision BETWEEN 0 AND 9007199254740991
  )
) STRICT;

CREATE TABLE workspaces (
  workspace_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0 CHECK (
    revision BETWEEN 0 AND 9007199254740991
  ),
  UNIQUE (project_id, name)
) STRICT;

CREATE TABLE workspace_paths (
  workspace_path_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  path_ordinal INTEGER NOT NULL CHECK (
    path_ordinal BETWEEN 0 AND 9007199254740991
  ),
  created_at TEXT NOT NULL,
  UNIQUE (workspace_id, path),
  UNIQUE (workspace_id, path_ordinal)
) STRICT;

CREATE TABLE tasks (
  task_id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(project_id) ON DELETE RESTRICT,
  title TEXT NOT NULL,
  agent_seq_high_water INTEGER NOT NULL DEFAULT 0 CHECK (
    agent_seq_high_water BETWEEN 0 AND 9007199254740991
  ),
  archived_at TEXT,
  purge_after TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0 CHECK (
    revision BETWEEN 0 AND 9007199254740991
  )
) STRICT;

CREATE TABLE sessions (
  session_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE RESTRICT,
  task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
  root_agent_id TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  archived_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0 CHECK (
    revision BETWEEN 0 AND 9007199254740991
  )
) STRICT;

CREATE TABLE agents (
  agent_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
  session_id TEXT REFERENCES sessions(session_id) ON DELETE RESTRICT,
  parent_agent_id TEXT REFERENCES agents(agent_id) ON DELETE RESTRICT,
  is_subagent INTEGER GENERATED ALWAYS AS (
    CASE WHEN parent_agent_id IS NULL THEN 0 ELSE 1 END
  ) STORED,
  name TEXT NOT NULL,
  model TEXT NOT NULL,
  model_reasoning_effort TEXT NOT NULL,
  policy_preset TEXT NOT NULL,
  created_seq INTEGER NOT NULL CHECK (
    created_seq BETWEEN 1 AND 9007199254740991
  ),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0 CHECK (
    revision BETWEEN 0 AND 9007199254740991
  ),
  CHECK (is_subagent IN (0, 1))
) STRICT;

CREATE TABLE agent_sessions (
  session_id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL UNIQUE REFERENCES agents(agent_id) ON DELETE CASCADE,
  pending_seq_high_water INTEGER NOT NULL DEFAULT 0 CHECK (
    pending_seq_high_water BETWEEN 0 AND 9007199254740991
  ),
  pending_revision INTEGER NOT NULL DEFAULT 0 CHECK (
    pending_revision BETWEEN 0 AND 9007199254740991
  ),
  context_ordinal_high_water INTEGER NOT NULL DEFAULT 0 CHECK (
    context_ordinal_high_water BETWEEN 0 AND 9007199254740991
  ),
  context_revision INTEGER NOT NULL DEFAULT 0 CHECK (
    context_revision BETWEEN 0 AND 9007199254740991
  ),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
```

Migration 必须插入唯一 `singleton_id=1` 行。Migration 009 创建默认 Project `project:default`，并把 `root` 固定为 `.`。它把旧 Task 归属到该 Project，并从 Root Agent 的内部 AgentSession 回填 aggregate Session。每个客户端可见业务事务必须递增 `instance_state.state_revision`。事务只要改变某个 `Page<T>.items` 的任一 wire 字段、成员、排序或过滤结果，就必须在同一事务中递增对应 `collection_revisions` 行。`collection_key` 使用规范化 Route 集合和 owner ID，例如 `projects`、`project:<id>:tasks`、`project:<id>:workspaces`、`task:<id>:sessions`、`session:<id>:agents`、`tasks`、`task:<id>:agents`、`agent:<id>:runs`、`agent:<id>:model-attempts`、`run:<id>:steps`、`step:<id>:attempts`、`step:<id>:partitions`、`step:<id>:calls`、`calls`、`agent:<id>:context-overrides` 和 `agent:<id>:projection-decisions`。无关集合不得递增。Projection Decision 只递增独立 Projection collection revision。它不得递增业务集合 revision、Context revision 或 `state_revision`。Provider Cache 诊断、日志和纯读取不得递增任何集合 revision。

Store 必须验证 Parent 与 Child 属于同一 Task。Store 必须拒绝 Parent 环。

`is_subagent` 是生成列。`subagent_list` 不是数据库字段。

`Session` 是用户可见的聚合资源。`AgentSession` 是每个 Agent 独有的内部运行资源。Root Agent 创建 Session 和自己的 AgentSession。Subagent 创建自己的 AgentSession，并复用 Parent Agent 的 aggregate Session。Session 归属由 `agents.session_id` 生成，不能由客户端单独提交。

Migration 011 为 `agents` 增加可空的 `workspace_id` 外键（`ON DELETE RESTRICT`）。Migration 012 完成旧行 backfill 后，用 INSERT/UPDATE trigger 禁止新的 `tasks.project_id`、`agents.session_id` 或 `agents.workspace_id` 为 `NULL`，并强制 Session 的 Project/Task、Agent 的 Task/aggregate Session/Workspace、Parent/Child 和 Root Agent 关系一致。物理可空性只保留 SQLite `ALTER TABLE` 的兼容边界，不是当前 Store 语义。Root Agent 未指定 Workspace 时绑定默认 Workspace；Subagent 和 Fork 复制来源 Agent 的 Workspace。Workspace 至少有一个路径，按 `path_ordinal` 返回，第一个路径用于相对路径；同一 Project 必须恰有一个 `is_default=1` 的 Workspace。

Workspace CRUD 使用 `project:<project_id>:workspaces` collection revision。更新需要 Workspace revision CAS，并且目标 Workspace 没有活动 Agent 或绑定到该 Workspace 的非终态 Direct Call；删除还要求目标不是默认 Workspace、没有任何 Agent 绑定且没有任何 Direct Call 历史引用。`calls.workspace_id` 使用 `ON DELETE RESTRICT` 保存执行环境归属；Store 必须在删除前把该约束归一化为 `WORKSPACE_NOT_DELETABLE`，不能暴露 SQLite 外键错误。创建并切换 Project 默认 Workspace 前，旧默认 Workspace 也必须没有活动 Agent 或 Direct Call，以免默认路径在排队和派发之间改变。Workspace 路径在 Store transaction 之前由 Executor 解析为允许范围内的实际目录，因此 Store 只保存已解析绝对路径。

Task 只有在全部运行对象终态后才能设置 `archived_at`。归档后，Store 必须拒绝新 Message、Run、Step、Call、Context 修改和 Capability 刷新。aggregate Session 只有在其全部 AgentSession 没有非终态 Run、ModelAttempt、Call 或 PendingMessage 后才能归档。归档后的 Session 也拒绝 Agent、Assignment、Compaction 和标题修改。Project 只有在没有活动 Task 和运行对象后才能归档。恢复 Session 前，所属 Task 和 Project 必须活动。恢复操作清除对应资源的归档字段。受控清理只接受已归档 Task。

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
  revision INTEGER NOT NULL DEFAULT 0 CHECK (
    revision BETWEEN 0 AND 9007199254740991
  ),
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
  pending_seq INTEGER NOT NULL CHECK (
    pending_seq BETWEEN 1 AND 9007199254740991
  ),
  created_at TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0 CHECK (
    revision BETWEEN 0 AND 9007199254740991
  ),
  UNIQUE (session_id, pending_seq)
) STRICT;
```

Store 不能使用 `MAX(pending_seq)+1`。它必须递增 `agent_sessions.pending_seq_high_water`。

PendingMessage 入队、编辑、撤回、重排和 `BeginStep` 消费都必须递增 `agent_sessions.pending_revision`。编辑还递增 PendingMessage 和原用户 Message revision。重排按请求顺序分配大于旧 high water 的新 `pending_seq`，递增每个对象 revision，并禁止跨 AgentSession、遗漏、重复或增加当前集合以外的 ID。

Store 必须验证 Message 的 `agent_id` 与目标 Session 的 Agent 相同。跨 Agent send 和 broadcast 必须先为每个目标创建独立 Message。

客户端创建的用户 Message 保存 `client_id`、Idempotency-Key 和请求摘要。`message_ingress_requests` 是响应重放账本。它在 PendingMessage 被消费和删除后仍保存原 `message_id`、`pending_seq` 和 `run_id`。同一客户端和请求键只能绑定同一目标 Agent 与正文。重放相同请求读取该表并返回原结果，不创建第二条 Message。

SES-02 与 CORE-10 至 CORE-12 使用独立的完整响应 replay 账本：

```sql
CREATE TABLE frontend_ingress_requests (
  client_id TEXT NOT NULL,
  route TEXT NOT NULL,
  request_id TEXT NOT NULL,
  request_digest TEXT NOT NULL,
  task_id TEXT REFERENCES tasks(task_id) ON DELETE CASCADE,
  response_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (client_id, route, request_id)
) STRICT;

CREATE INDEX idx_frontend_ingress_task
ON frontend_ingress_requests(task_id);
```

`route` 使用稳定 Route template，不包含 path 参数值。SES-02 的 `request_digest` 覆盖客户端标识、Task ID 和完整 wire body；CORE-10 至 CORE-12 覆盖客户端标识、目标 Agent 和完整 wire body。Store 必须在同一个事务中查询 replay、写业务对象和写 `response_json`。相同摘要返回已保存响应。SES-02 摘要冲突返回 `SESSION_REQUEST_KEY_CONFLICT`，Subagent mutation 返回 `MESSAGE_REQUEST_KEY_CONFLICT`。Task purge 可以通过 `task_id` 删除所属 replay 行。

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
  revision INTEGER NOT NULL DEFAULT 0 CHECK (
    revision BETWEEN 0 AND 9007199254740991
  )
) STRICT;

CREATE TABLE steps (
  step_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  step_ordinal INTEGER NOT NULL CHECK (
    step_ordinal BETWEEN 1 AND 9007199254740991
  ),
  status TEXT NOT NULL CHECK (
    status IN ('MODEL_STREAMING', 'WAITING_CALLS',
               'COMPLETED', 'FAILED', 'CANCELLED', 'INTERRUPTED')
  ),
  model TEXT NOT NULL,
  model_reasoning_effort TEXT NOT NULL,
  input_message_ids_json TEXT NOT NULL,
  goal_message_ids_json TEXT NOT NULL,
  context_revision_at_start INTEGER NOT NULL CHECK (
    context_revision_at_start BETWEEN 0 AND 9007199254740991
  ),
  context_high_water INTEGER NOT NULL CHECK (
    context_high_water BETWEEN 0 AND 9007199254740991
  ),
  assistant_message_id TEXT REFERENCES messages(message_id) ON DELETE SET NULL,
  reactive_compaction_attempted INTEGER NOT NULL DEFAULT 0 CHECK (
    reactive_compaction_attempted IN (0, 1)
  ),
  attempt_ordinal_high_water INTEGER NOT NULL DEFAULT 0 CHECK (
    attempt_ordinal_high_water BETWEEN 0 AND 9007199254740991
  ),
  stream_closed INTEGER NOT NULL DEFAULT 0 CHECK (stream_closed IN (0, 1)),
  created_at TEXT NOT NULL,
  stream_closed_at TEXT,
  ended_at TEXT,
  error_code TEXT,
  revision INTEGER NOT NULL DEFAULT 0 CHECK (
    revision BETWEEN 0 AND 9007199254740991
  ),
  UNIQUE (run_id, step_ordinal)
) STRICT;

CREATE TABLE message_ingress_requests (
  client_id TEXT NOT NULL,
  client_request_id TEXT NOT NULL,
  request_digest TEXT NOT NULL,
  message_id TEXT NOT NULL UNIQUE REFERENCES messages(message_id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES agent_sessions(session_id) ON DELETE CASCADE,
  pending_seq INTEGER NOT NULL CHECK (
    pending_seq BETWEEN 1 AND 9007199254740991
  ),
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (client_id, client_request_id),
  UNIQUE (session_id, pending_seq)
) STRICT;

CREATE TABLE model_attempts (
  attempt_id TEXT PRIMARY KEY,
  attempt_kind TEXT NOT NULL CHECK (
    attempt_kind IN ('agent', 'compaction')
  ),
  session_id TEXT NOT NULL REFERENCES agent_sessions(session_id) ON DELETE CASCADE,
  step_id TEXT REFERENCES steps(step_id) ON DELETE CASCADE,
  operation_id TEXT,
  operation_purpose TEXT CHECK (
    operation_purpose IS NULL OR operation_purpose IN (
      'manual', 'automatic', 'reactive', 'fork'
    )
  ),
  operation_run_id TEXT REFERENCES runs(run_id) ON DELETE CASCADE,
  operation_step_id TEXT REFERENCES steps(step_id) ON DELETE CASCADE,
  attempt_ordinal INTEGER NOT NULL CHECK (
    attempt_ordinal BETWEEN 1 AND 9007199254740991
  ),
  status TEXT NOT NULL CHECK (
    status IN ('PREPARED', 'STREAMING', 'COMPLETED',
               'FAILED', 'CANCELLED', 'INTERRUPTED')
  ),
  reason TEXT NOT NULL CHECK (
    reason IN ('initial', 'provider_retry', 'fallback', 'reactive_compaction')
  ),
  model_reference TEXT NOT NULL,
  model_reasoning_effort TEXT NOT NULL,
  context_revision INTEGER NOT NULL CHECK (
    context_revision BETWEEN 0 AND 9007199254740991
  ),
  context_high_water INTEGER NOT NULL CHECK (
    context_high_water BETWEEN 0 AND 9007199254740991
  ),
  work_context_revision INTEGER NOT NULL CHECK (
    work_context_revision BETWEEN 0 AND 9007199254740991
  ),
  work_context_digest TEXT NOT NULL,
  request_context_frame_digest TEXT NOT NULL,
  token_estimate_json TEXT NOT NULL,
  preparation_metadata_version INTEGER NOT NULL DEFAULT 2 CHECK (
    preparation_metadata_version IN (1, 2)
  ),
  source_digest TEXT,
  profile_id TEXT,
  profile_version INTEGER CHECK (profile_version IS NULL OR profile_version > 0),
  profile_digest TEXT,
  input_digest TEXT NOT NULL,
  provider_request_digest TEXT,
  preparation_digest TEXT,
  context_projection_digest TEXT NOT NULL,
  context_budget_plan_json TEXT NOT NULL,
  preparation_metadata_json TEXT,
  schema_manifest_digest TEXT,
  tool_order_digest TEXT,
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
    call_ordinal_high_water BETWEEN 0 AND 9007199254740991
  ),
  partition_ordinal_high_water INTEGER NOT NULL DEFAULT 0 CHECK (
    partition_ordinal_high_water BETWEEN 0 AND 9007199254740991
  ),
  created_at TEXT NOT NULL,
  started_at TEXT,
  ended_at TEXT,
  error_code TEXT,
  revision INTEGER NOT NULL DEFAULT 0 CHECK (
    revision BETWEEN 0 AND 9007199254740991
  ),
  UNIQUE (step_id, attempt_ordinal),
  UNIQUE (attempt_kind, operation_id, attempt_ordinal),
  CHECK (
    (attempt_kind = 'agent'
      AND step_id IS NOT NULL
      AND operation_id IS NULL
      AND operation_purpose IS NULL
      AND operation_run_id IS NULL
      AND operation_step_id IS NULL
      AND schema_manifest_digest IS NOT NULL
      AND reason IN ('initial', 'provider_retry', 'fallback', 'reactive_compaction')
      AND (
        (preparation_metadata_version = 1 AND tool_order_digest IS NULL)
        OR
        (preparation_metadata_version = 2 AND tool_order_digest IS NOT NULL)
      ))
    OR
    (attempt_kind = 'compaction'
      AND step_id IS NULL
      AND operation_id IS NOT NULL
      AND operation_purpose IS NOT NULL
      AND operation_purpose IN ('manual', 'automatic', 'reactive', 'fork')
      AND reason IN ('initial', 'provider_retry', 'fallback')
      AND (
        (attempt_ordinal = 1 AND reason = 'initial')
        OR
        (attempt_ordinal > 1 AND reason IN ('provider_retry', 'fallback'))
      )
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
      AND schema_manifest_digest IS NULL
      AND tool_order_digest IS NULL)
  ),
  CHECK (
    (preparation_metadata_version = 1
      AND source_digest IS NULL
      AND profile_id IS NULL
      AND profile_version IS NULL
      AND profile_digest IS NULL
      AND provider_request_digest IS NULL
      AND preparation_digest IS NULL
      AND preparation_metadata_json IS NULL)
    OR
    (preparation_metadata_version = 2
      AND source_digest IS NOT NULL
      AND profile_id IS NOT NULL
      AND profile_version IS NOT NULL
      AND profile_digest IS NOT NULL
      AND provider_request_digest IS NOT NULL
      AND preparation_digest IS NOT NULL
      AND preparation_metadata_json IS NOT NULL
      AND provider_cache_json IS NOT NULL)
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
  schema_ordinal INTEGER NOT NULL CHECK (
    schema_ordinal BETWEEN 1 AND 9007199254740991
  ),
  capability_id TEXT NOT NULL,
  definition_digest TEXT NOT NULL,
  definition_json TEXT NOT NULL,
  PRIMARY KEY (attempt_id, capability_id),
  UNIQUE (attempt_id, schema_ordinal)
) STRICT;
```

`runs.goal_message_ids_json` 按消费顺序累计该 Run 已消费的 PendingMessage。`steps.goal_message_ids_json` 保存 `BeginStep` 时的固定副本。`steps.input_message_ids_json` 只保存本 Step 新消费的 Message。`initial_step_pending=1` 表示 Subagent 需要从初始或复制 Context 开始首个 Step。`tool_continuation_pending=1` 表示已 Yield 的 Tool Result 还需要下一次模型请求。`BeginStep` 必须原子清除两个标记。Automatic Compaction 失败和显式 Run retry 必须保留或复制这些字段。

`message_ingress_requests` 必须与同一事务创建或复用的 Message、Pending sequence 和 Run 一致。Store 处理重放时只读取该表，不依赖 `pending_messages` 行仍然存在。

`agents.model`、`steps.model` 和 `model_attempts.model_reference` 必须保存完整 `provider/model`。所有写入这些列的 Store Command 必须先复用 `lens-model-ref` 校验。Store 不得把 Provider ID 和裸模型名拆成两个权威字段。Provider Adapter 可以在派发时按第一个 `/` 拆分该值，但拆分结果不得回写为模型标识。

Step 保存逻辑轮次开始时的 Full Context revision、Full Context ordinal 高水位和本次消费的有序 Message ID。Reactive Compaction 不覆盖这些字段。每次 Agent 或 Compaction Provider 请求创建新的 ModelAttempt。`kind=agent` Attempt 绑定 Step，并允许 `initial|provider_retry|fallback|reactive_compaction` reason。`kind=compaction` Attempt 通过 `operation_id` 绑定一次 Compaction，只允许 `initial|provider_retry|fallback` reason，并用 `operation_purpose=manual|automatic|reactive|fork` 区分触发路径。首个 operation Attempt 必须使用 `reason=initial`；后续 Attempt 只能使用 `provider_retry|fallback`。Automatic 和 Reactive Compaction 通过 `operation_run_id` 绑定 Run。Reactive Compaction 还通过 `operation_step_id` 绑定原 Step。Store 必须验证所有 owner 属于同一 AgentSession。Auto Review 不创建 ModelAttempt。

Frozen Sampling Round 和 Frozen Compaction Operation Source 都是进程内 input-only 快照。数据库不为两者建立表、ID、状态机或当前指针。`attempt_kind=agent` 时，`source_digest` 摘要覆盖 Frozen Sampling Round 来源。`attempt_kind=compaction` 时，`source_digest` 摘要覆盖 Frozen Compaction Operation Source。数据库 metadata 不足以重建任一完整来源对象。

`context_projection_digest` 覆盖 Processed Context 的有序 Provider-neutral Segment 和 Full Context source map。`work_context_digest` 覆盖 Work Context source revision、local transform digest、来源映射和工作正文。`request_context_frame_digest` 覆盖 `system`、`messages`、`tool_list`、`tool_choice`、`tool_result`、Pending 输入和预算字段。`token_estimate_json` 保存本次请求前的 estimate、`verified|estimated|unknown`、estimator ID/version、输入 digest 和阈值。`input_digest` 保存完整 Frozen Provider Request 的 `request_fingerprint`。`profile_digest` 覆盖完整 Model Harness Profile。`provider_request_digest` 覆盖模型实际接收的语义输入。`preparation_digest` 覆盖 `source_digest`、Full/Work Context、RequestContextFrame、Profile、Compiler、适用的 Schema Manifest 和 Tool order、Projection、Budget、Strategy、Provider Request 和 `request_fingerprint`。所有摘要字段必须使用带算法版本的 canonical serialization。

`preparation_metadata_json` 只保存 metadata。它包含 Compiler ID/version、Context Processing Strategy ID/version、Full/Work Context 来源 ID/version/digest、RequestContextFrame digest、Projection/预算/token estimate 摘要、降级诊断和 Transport Envelope excluded 标记。它不得保存 Work Context 正文、Processed Context 正文、Profile 正文、完整 Prompt、Secret 或 Transport Envelope。

`preparation_metadata_version=2` 是当前唯一写入格式。所有新 ModelAttempt 必须使用该值，并写入必需的 preparation metadata 和 digest。DDL 保留 `version=1` 的只读表示，但当前 `001-core.sql` 不创建这类业务行，也不把旧数据库升级为该格式。Store 不得创建 format 1 行，也不得为 format 1 伪造来源、Profile、Provider Request 或 preparation digest。

`provider_retry` 必须复制来源 Attempt 的全部 Prepared Model Attempt metadata 和 digest。`fallback` 固定 `source_digest`、Full Context revision/high water 和适用的 Schema Manifest，但接受目标 Profile 的 Work Context 派生、Projection、Budget、Strategy、Request、Prefix/Cache metadata 和新 preparation digest。Sibling preparation 必须拥有独立 metadata，不能覆盖来源 Attempt。Store 不保存完整 Round、Frozen Compaction Operation Source、Profile、Work Context、Processed Context、Provider Request 或 Prepared Model Attempt。

`prompt_prefix_manifest_json` 只保存有序段 metadata，不保存正文。每项包含 fingerprint version、segment ordinal、Provider-visible container、类型、来源版本、byte/token 数、段/prefix digest、`stability=stable|dynamic|unknown`、缓存资格、`prefix_reachable`、breakpoint 和原因。

`provider_cache_json` 保存 Cache Plan 与 postflight usage 诊断。它至少包含 `status`、`provider_visible_fingerprint_version`、`provider_visible_fingerprint`、breakpoint ordinals、Segment stability、Prefix Barrier、prefix divergence、diagnostics 和 `hints_applied=false`。Planner 抛错时使用 `status=indeterminate`、`cache_planner_failed`、当前版本和原段 fingerprint；Manifest 与 breakpoint 为空。Compaction 使用 `status=unsupported`。流结束后可以加入可靠 `cache_read_input_tokens`、`cache_write_input_tokens` 和 `cache_hit_observed`；缺失值必须保持 unknown。Postflight 写入不得改变 preflight Plan。该 JSON 不保存 Prompt 或 Profile 正文，不得驱动 Policy、Call、Result、Recovery 或业务状态。

只有 `kind=agent` Attempt 可以拥有 `attempt_capability_schemas`。Compaction 不取得 Capability Definition，也不解析 Tool block。Provider Adapter 只在确认 usage 可靠时写入 ModelAttempt 的三个 `provider_*_tokens` 字段。三个字段必须同时为空或同时有值。

Step 不保存可变 `current_attempt_id` 指针。当前活动 Agent Attempt 是该 Step 唯一的 `PREPARED` 或 `STREAMING` 行。每个 Compaction operation 也最多有一个活动 Attempt。没有非终态 Attempt 时，最高 `attempt_ordinal` 只用于历史和下一 ordinal 计算，不能被当作仍在执行。

## 6. Call 分区

```sql
CREATE TABLE call_partitions (
  partition_id TEXT PRIMARY KEY,
  step_id TEXT NOT NULL REFERENCES steps(step_id) ON DELETE CASCADE,
  attempt_id TEXT NOT NULL REFERENCES model_attempts(attempt_id) ON DELETE CASCADE,
  partition_ordinal INTEGER NOT NULL CHECK (
    partition_ordinal BETWEEN 1 AND 9007199254740991
  ),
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
  call_ordinal INTEGER CHECK (
    call_ordinal IS NULL
    OR call_ordinal BETWEEN 1 AND 9007199254740991
  ),
  provider_call_id TEXT,
  source TEXT NOT NULL CHECK (source IN ('user', 'llm')),
  requested_capability TEXT NOT NULL,
  capability_id TEXT,
  capability_definition_digest TEXT,
  arguments_json TEXT,
  policy_value TEXT CHECK (
    policy_value IS NULL OR policy_value IN (
      'read_only', 'workspace_write', 'external', 'ask', 'auto_approve', 'full_access'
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
  auto_review_passed INTEGER CHECK (
    auto_review_passed IS NULL OR auto_review_passed IN (0, 1)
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
  user_prompt_json TEXT,
  adapter_state_json TEXT,
  started_at TEXT,
  completed_at TEXT,
  yielded_at TEXT,
  revision INTEGER NOT NULL DEFAULT 0 CHECK (
    revision BETWEEN 0 AND 9007199254740991
  ),
  UNIQUE (attempt_id, call_ordinal, provider_call_id, call_id),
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
      AND (
        (state = 'WAITING_REVIEW'
          AND auto_review_passed IS NULL)
        OR
        (state <> 'WAITING_REVIEW'
          AND auto_review_passed IS NOT NULL)
      ))
    OR
    ((policy_value IS NULL OR policy_value <> 'auto_approve')
      AND state <> 'WAITING_REVIEW'
      AND auto_review_passed IS NULL)
  ),
  CHECK (
    auto_review_passed IS NULL
    OR auto_review_passed = 0
    OR state IN ('QUEUED', 'EXECUTING', 'COMPLETED', 'YIELDED')
  ),
  CHECK (source = 'llm' OR state <> 'YIELDED')
) STRICT;

CREATE TABLE attempt_tool_ordinals (
  attempt_id TEXT NOT NULL REFERENCES model_attempts(attempt_id) ON DELETE CASCADE,
  tool_ordinal INTEGER NOT NULL CHECK (
    tool_ordinal BETWEEN 1 AND 9007199254740991
  ),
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

Store 必须验证 LLM-owned Call、Partition、`kind=agent` ModelAttempt 和 Step 属于同一链。`call_ordinal` 等于 Provider Adapter 提供的 Tool ordinal。`call_ordinal`、`partition_ordinal` 和 `provider_call_id` 都在 Attempt 内唯一。Direct Call 的 `attempt_id`、`step_id` 和 `partition_id` 都为空，并保存非空 `workspace_id`；其 Project 通过 Workspace 推导，`session_id` 可以为空。兼容 `session_id` 非空时必须与 Workspace 属于同一 Project。LLM-owned Call 的 `workspace_id` 为空，通过 owner Agent 解析 Workspace。Migration 013 重建 `calls` 表并强制这两个分支，同时保留 version 12 的 Call、Result、Artifact 和复合外键。

Store 在插入 LLM-owned Call 和 Tool ordinal 账本前必须重新验证 `provider_call_id`：非空、UTF-8 不超过 4096 byte，且不含 ASCII control。该检查是 Provider Adapter 边界验证后的防御性合同。失败时整个 Store Command 拒绝，不得部分写入；Runtime 按 `MODEL_TOOL_BLOCK_INVALID` 终结当前流。无效 ID 不写 `disposition=incomplete`。

`attempt_tool_ordinals` 保存 Provider Tool choice 顺序账本。完整 block 和 Call 在同一事务中写 `disposition=call`。复合外键保证账本的 Attempt、ordinal、Provider Call ID 和 Harness Call ID 指向同一 Call。流结束时确认不完整的 block 写 `disposition=incomplete`，但不创建 Call。复合外键因 `call_id=NULL` 不检查该行。两种 disposition 都连续推进 `call_ordinal_high_water`。后续完整 block 只有在所有更小 ordinal 已写入账本后才能提交。

`policy_value=auto_approve` 的有效 LLM-owned Call 初始 canonical 状态必须为 `state=WAITING`、`wait_reason=policy_review`，且 `auto_review_passed IS NULL`。version 1 至 version 6 的兼容 DDL 仍把该状态写为旧 `state=WAITING_REVIEW`；CreateStreamCall 不创建 Review 实体或 ModelAttempt。明确批准时，Store 写 `auto_review_passed=1`，并把 Call 改为 `QUEUED`。其他结果写 `auto_review_passed=0`，并把 Call 改为 `state=WAITING`、`wait_reason=user_input`，同时更新兼容列。用户随后手动批准时，该字段保持 0。Call、Run、shutdown 或 Recovery 在 Review 完成前取消 Call 时，Store 也写 0。数据库不得保存 Auto Review Prompt、响应、reason、错误、usage、Cache、Profile 或尝试记录。

`user_prompt_json` 保存用户可见的 `user-question-v1` 或 `mcp-input-required-v1` 请求。MCP 等待用户的 Call 使用 canonical `state=WAITING`、`wait_reason=user_input`；兼容列仍保存旧 `state=WAITING_USER`，并另外把 `adapter_state_json` 保存为版本化 continuation：只包含 MCP Client 下一次 `tools/call` 所需的 opaque `requestState` 和已接受的 `inputResponses`。用户通过 `AnswerCall` 提交时，Store 使用 Call revision CAS 合并当前请求的 response，清除 `user_prompt_json` 并把 Call 重新置为 `QUEUED`；MCP Adapter 读取 continuation 后发出新的 JSON-RPC request。Call 完成、取消、Recovery 或 shutdown 时两个字段都必须清除。`adapter_state_json` 不得被当作执行事实，也不得在 Store 事务中解析外部 MCP 内容。

Direct Call 的 `client_request_digest` 使用版本化 wire 规范化规则覆盖 Capability selector、有效 `workspace_id` 和原始 JSON arguments。兼容 Session 请求使用 `wire-request-v1` 并覆盖 `session_id`；无 Session 请求使用 `wire-request-v2`。它不依赖当前 Registry、Definition 或参数 Schema。Runtime 先在当前 Project 内解析 Workspace，再使用该 digest 在解析 Capability 前判断同一请求键是否绑定相同内容。

Partition 完成条件为：

- `is_closed=1`。
- Partition 内所有 Call 为 canonical `state=TERMINAL`，并且已经有规范化 Result。`yielded_at` 是否为空只决定 Result 是否已经交付，不改变 Call 的生命周期状态；旧兼容列可能分别为 `COMPLETED` 或 `YIELDED`。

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
  ordinal INTEGER NOT NULL CHECK (
    ordinal BETWEEN 1 AND 9007199254740991
  ),
  PRIMARY KEY (result_id, artifact_id),
  UNIQUE (result_id, ordinal)
) STRICT;
```

每个 Call 最多有一个 Result。Result 形成后不再编辑。大内容必须写入 Artifact 文件。

普通 validation error、Adapter 错误、非零退出、超时或 Result normalizer 错误也必须创建唯一规范化 Result，并把 Call 设为 canonical `state=TERMINAL`、`outcome=failed`。`outcome=failed` 不会自动终结所属 Step 或 Run。全部 LLM-owned Call 进入 `state=TERMINAL` 后，`YieldStepResults` 按 `call_ordinal` 整批处理成功和失败 Result。

Artifact 文件采用应用管理的稳定路径。数据库保存 SHA-256 和字节长度。读取时可以验证文件。

Artifact metadata 索引只返回 `artifact_id`、producer Call、可推导的 Project/Task/aggregate Session/Agent 归属、SHA-256、byte 长度、media type 和创建时间。它不得返回 `file_path`。`ownership=owned` 只匹配有 Step 的 Agent Call Artifact；`ownership=direct` 只匹配仍有 producer Call 且没有 Step 的 Direct Call Artifact。Direct Call Artifact 的归属字段为 `null`。索引按 `(created_at, artifact_id)` 分页，并绑定 `artifacts` collection revision。

本架构不使用 Content Store，也不按正文摘要合并 Message 或 Result。

## 8. ContextItem、Full Context 与 Work Context

Full Context 是 AgentSession 的逻辑 Canonical Context，不等同于单一 `context_items` 表。`context_items` 保存可见的 Message、Result、Artifact 和 Compaction 顺序；Message、Result、Artifact、ContextOverride、`attempt_capability_schemas`、`attempt_tool_ordinals`、Model Harness Profile 快照和 Tool Result 关系共同提供 Full Context 中的 `system`、`user`、`tool_list`、`tool_choice` 和 `tool_result` 来源。Runtime 必须能按 Full Context revision/high water 重建全部类别和原始顺序，不能只保存一次 Provider Request 的临时正文。

Work Context 是从 Full Context 派生的运行时快照，不是 `ContextItem`，也不创建新的 Message、Result、Artifact、Call 或 Compaction。它可以保存于进程内；数据库只需保存 `work_context_revision`、`work_context_digest`、`request_context_frame_digest`、token estimate、source digest 和 Projection Decision metadata，使新 preparation 能验证缓存并在进程重启后从 Full Context 重建。`snip`、`microcompact`、Tool Result Budget 和 Context Collapse 只替换 Work Context，不递增 Session `context_revision` 或 `state_revision`。

LLM Compaction 是唯一把缩减结果写入 Full Context 的上下文处理。Store 在一个事务中追加 Compaction 和 Preserved Segment，递增 `context_revision`，然后使所有旧 Work Context Snapshot 失效。Runtime 必须从新 Full Context 重建 Work Context；不得把旧 Work Context 的裁剪正文写回 `context_items`。

### 8.1 ContextItem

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
  revision INTEGER NOT NULL DEFAULT 0 CHECK (
    revision BETWEEN 0 AND 9007199254740991
  )
) STRICT;

CREATE TABLE context_items (
  context_item_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES agent_sessions(session_id) ON DELETE CASCADE,
  turn_group_id TEXT NOT NULL REFERENCES context_turn_groups(turn_group_id) ON DELETE CASCADE,
  turn_group_ordinal INTEGER NOT NULL CHECK (
    turn_group_ordinal BETWEEN 1 AND 9007199254740991
  ),
  ordinal INTEGER NOT NULL CHECK (
    ordinal BETWEEN 1 AND 9007199254740991
  ),
  kind TEXT NOT NULL CHECK (
    kind IN ('message', 'result', 'artifact', 'compaction')
  ),
  message_id TEXT REFERENCES messages(message_id) ON DELETE RESTRICT,
  result_id TEXT REFERENCES results(result_id) ON DELETE RESTRICT,
  artifact_id TEXT REFERENCES artifacts(artifact_id) ON DELETE RESTRICT,
  visible INTEGER NOT NULL DEFAULT 1 CHECK (visible IN (0, 1)),
  created_at TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0 CHECK (
    revision BETWEEN 0 AND 9007199254740991
  ),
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
  revision INTEGER NOT NULL DEFAULT 0 CHECK (
    revision BETWEEN 0 AND 9007199254740991
  ),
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
  full_context_revision INTEGER NOT NULL CHECK (
    full_context_revision BETWEEN 0 AND 9007199254740991
  ),
  full_context_high_water INTEGER NOT NULL CHECK (
    full_context_high_water BETWEEN 0 AND 9007199254740991
  ),
  source_set_digest TEXT NOT NULL,
  work_context_source_digest TEXT NOT NULL,
  request_context_frame_digest TEXT NOT NULL,
  override_set_digest TEXT,
  tokenizer_id TEXT NOT NULL,
  estimator_id TEXT NOT NULL,
  estimator_version TEXT NOT NULL,
  stage_version TEXT NOT NULL,
  config_digest TEXT NOT NULL,
  decision_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (anchor_context_item_id, stage, decision_key)
) STRICT;
```

`structured_json` 保存任意 JSON 值的结构化结果。一个 Call 只能有一个 Result；`normalized_text` 和 `structured_json` 都可以为 `NULL`，Artifact 可以为零或多个。MCP `structuredContent` 必须在保存前通过工具的 `outputSchema` 校验。

Store 使用 `context_ordinal_high_water` 分配追加 ordinal。每次追加、编辑、Override、可见性修改、重排或 Compaction 都必须递增 `context_revision`。重排可以重新编号未锁定范围。重排必须在一个事务中先移动到临时 ordinal，再写最终 ordinal。

每个 ContextItem 必须属于一个 TurnGroup。普通 Message、Artifact 和 Compaction 可以使用单项 Group；一个 Assistant response、其全部 `tool_use` part 和 Result 使用同一个 `assistant_turn` Group。Store 只能在 Group 为 `COMPLETE` 后写入可供 Context Build 使用的 ContextItem，并允许编辑、Override、可见性、重排、Compaction 或 Fork。模型流结束但 Result 尚未齐全时可以保留不含 ContextItem 的 `OPEN` Group；失败、取消或 Recovery 把它设为 `ABORTED`。Store 必须对完整 Group 原子执行可见性和重排。Group 内 ContextItem 必须在全局 ordinal 中连续。

Store 必须验证 `context_turn_groups.session_id = context_items.session_id`，并验证 Group 中所有 Message 属于该 Session 的 Agent。Result 和 Artifact 仍可按跨 Agent 引用规则来自其他 Agent。

`context_overrides` 只保存模型可见替代正文或追加注释。`target_key` 的解释由 `target_kind` 决定：`turn_group` 使用 Group ID，`context_item` 使用 ContextItem ID，`message_part` 使用 Assistant Provider-neutral `part_id`，`call` 使用 Harness `call_id`。`call` selector 覆盖对应 `tool_use` part、Result 和该 Tool turn 的 Artifact 引用；`message_part` 只覆盖所选 part。Store 必须验证 selector 位于 `turn_group_id` 指定的 Group，并把 selector 覆盖的 provider-neutral 来源原子集合算出。新 Override 与同 Group 中既有 Override 的来源集合相交时返回 `CONTEXT_OVERRIDE_OVERLAP`；系统不定义隐含优先级。

Override 不能替换来源外键或修改原 Message、Result、Artifact、Call。Server 对 selector 覆盖的每个 provider-neutral 来源原子计算 `fact_digest = "sha256:" + lowercase_hex(sha256(utf8(JCS({version:'context-override-fact-v1', kind, fact}))))`。`fact` 包含该原子的完整模型可见事实，不包含 Override。Server 再按模型输入顺序计算 `source_digest = "sha256:" + lowercase_hex(sha256(utf8(JCS({version:'context-override-source-v1', session_id, turn_group_id, target_kind, target_key, fact_digests}))))`。Builder 使用该摘要检测错配。错配时不应用 Override，并返回冲突诊断。Fork 或 Compaction 复制并映射 Override 时，Store 必须使用新 Session、selector 和映射后的来源事实重算 `source_digest`。创建、更新或删除 Override 都递增 Session Context revision。

`attempt_side_effect_ledgers.attempt_id` 是幂等键。Store 必须验证 `step_id` 是该 Attempt 的所属 Step，且 `context_item_id` 把 Ledger Message 作为可见单项 ContextItem 放入该 Session。失败、取消或 Recovery 重复请求创建 Ledger 时返回已有记录，不得追加第二个 Ledger Message、TurnGroup 或 ContextItem。

`projection_decisions` 是可删除的 Work Context 性能与稳定性记录，不是 ContextItem 或业务状态。`anchor_context_item_id` 只用于归属和删除；`decision_key` 是同一 anchor 和 stage 内由 Builder 稳定生成的投影单元键，例如 `part:<part_id>`、`call:<call_id>` 或折叠范围键。`source_set_digest`、`work_context_source_digest`、`request_context_frame_digest` 与 `override_set_digest` 必须覆盖该 Decision 的全部有序依赖项。只有键、Full Context revision/high water、Work source、RequestContextFrame、所有摘要和版本字段匹配时才能复用。`CacheProjectionDecisions` 和 `ResetProjectionDecisions` 只递增所属 Agent 的 `agent:<agent_id>:projection-decisions` collection revision。它们不递增 Full Context `context_revision` 或 `state_revision`。下一次 ModelAttempt 根据当前 Full Context 和有效 Work Context Decision 重新物化投影。

`kind=compaction` 使用 Message 保存写入 Full Context 的压缩正文。数据库不保存独立 Compaction 表或当前 Compaction 指针；Work Context 只通过 revision/digest metadata 失效和重建。

Compaction Message 的 `structured_json` 至少保存：

- 固定类型 `compaction` 和格式版本。
- 触发原因 `manual|automatic|reactive|fork`。
- 源 Session、Context revision 和高水位。
- 被总结前缀与 Preserved Segment 的源 ordinal 范围和 TurnGroup ID。
- 已应用 ContextOverride、Context Source、Projection 和 tokenizer 摘要。
- Compaction Provider、模型和配置摘要。

该元数据用于诊断和 CAS。手动 `compact_before(pivot)` 还保存 pivot TurnGroup ID。它不建立独立 Compaction 状态机，也不允许 Context Builder 跳过最近 Compaction 边界。

Store 从全部 Full Context item 中查询 ordinal 最大的 `kind=compaction`，不能先按 `visible` 过滤。该 Compaction 必须保持可见。它之前的范围在当前 Session 中锁定。Context Builder 只在确定边界后，为 Work Context 派生范围过滤可见项；Full Context 仍保留全部事实。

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
  revision INTEGER NOT NULL DEFAULT 0 CHECK (
    revision BETWEEN 0 AND 9007199254740991
  ),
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

Agent 的交互计划单独保存在 `agent_plans`，不写入 Context 事实：

```sql
CREATE TABLE agent_plans (
  agent_id TEXT PRIMARY KEY REFERENCES agents(agent_id) ON DELETE CASCADE,
  plan_json TEXT NOT NULL,
  explanation TEXT,
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision BETWEEN 0 AND 9007199254740991),
  updated_at TEXT NOT NULL
) STRICT;
```

`update_plan` 和 `update_todo` 在同一 Store Command 中 upsert 该行；首次写入的 revision 为 `0`，后续写入递增。事务同时递增 Agent revision，并发布 Agent detail 的 `entity.changed`。Plan 不属于 Context、ModelAttempt 或 Result，不能被模型文本直接推断为已持久化。

## 10. 索引

```sql
CREATE INDEX idx_tasks_project_archive
  ON tasks(project_id, archived_at, updated_at, task_id);

CREATE INDEX idx_sessions_task_order
  ON sessions(task_id, created_at, session_id);

CREATE INDEX idx_sessions_project_order
  ON sessions(project_id, created_at, session_id);

CREATE INDEX idx_agents_session_order
  ON agents(session_id, created_seq, agent_id);

CREATE INDEX idx_agents_task_parent
  ON agents(task_id, parent_agent_id, created_seq);

CREATE UNIQUE INDEX idx_workspaces_one_default
  ON workspaces(project_id)
  WHERE is_default = 1;

CREATE INDEX idx_workspaces_project_order
  ON workspaces(project_id, created_at, workspace_id);

CREATE INDEX idx_workspace_paths_workspace_order
  ON workspace_paths(workspace_id, path_ordinal, workspace_path_id);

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

CREATE INDEX idx_calls_workspace_lifecycle
  ON calls(workspace_id, lifecycle_state, created_at, call_id)
  WHERE workspace_id IS NOT NULL;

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

每个客户端可见业务事务必须递增 `instance_state.state_revision`。Runtime Snapshot 在一个只读事务中读取该值和有界运行状态。它只读取未归档 Task、Agent 摘要、内部 AgentSession revision/高水位、PendingMessage、非终态 Run、当前 Step、关联 Attempt/Partition/Call、attention 和 Capability 摘要。Project、aggregate Session 和 Session Agent Tree 使用正式 Route。Snapshot Query 可以计算 `subagent_list`、Capability Catalog 和 Partition 状态。

Task 标题、Agent 默认运行字段和 PendingMessage mutation 都使用 Store 串行写入边界与 revision CAS。Session timeline 在一个只读事务中连接 `messages` 和 `agents`，按 `(created_at, message_id)` 分页，并绑定 `session:<session_id>:timeline` collection revision。任何改变该 Session Message wire 表示或成员的 Store mutation 都必须推进该 revision。Artifact insert 或受控清理必须推进 `artifacts` collection revision。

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
2. 删除 Task Step 下的 Tool ordinal 账本和 Call。Call 删除会删除 Result。外部 Task ContextItem 已在事务内重新检查，因此不能被该级联静默删除。
3. 删除剩余 Partition、ModelAttempt 和 Step。
4. 按 `retry_of_run_id` 从叶到根删除 Run。
5. 删除 Message ingress 账本、Frontend ingress 账本、PendingMessage 和 Message。
6. 删除 Agent 的 Loaded、Assigned 和 Session 行。
7. 按 `parent_agent_id` 从叶到根删除 Agent。
8. 删除不再被 ContextItem 引用的候选 Artifact metadata。
9. 删除该 Task 的内部 owner-scoped `collection_revisions` 行。对被删除的正式 Task Session 和 Session Agent 集合递增 collection revision，使已有 cursor 失效。然后递增 `tasks`、Project Task 和 `calls` 等仍存在的受影响集合 revision。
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

v1 按版本顺序执行 `owner_id=core` 的已知 migration。空库依次执行 version 1 至 version 12：`001-core.sql`、`002-frontend-api.sql`、`003-context-streams.sql`、`004-capability-interactions.sql`、`005-mcp-mrtr.sql`、`006-ptc-parent-call.sql`、`007-lifecycle-state-outcome.sql`、`008-canonical-lifecycle-authority.sql`、`009-project-session-hierarchy.sql`、`010-control-surface.sql`、`011-workspaces.sql` 和 `012-project-workspace-integrity.sql`。version 4 增加 `calls.user_prompt_json` 并创建 `agent_plans`；version 5 增加 `calls.adapter_state_json`；version 6 增加 `calls.parent_call_id` 和索引；version 7 增加 lifecycle 列、backfill、legacy-to-canonical trigger 和索引；version 8 反转 trigger 方向并把唯一 live-object 索引切到 canonical 字段；version 9 创建 Project 和 aggregate Session，并回填旧 Task、Root Agent 和 Subagent 的归属；version 10 增加 PendingMessage 对象/集合 revision 和 Artifact 分页索引；version 11 创建 Project-owned Workspace、WorkspacePath、`agents.workspace_id` 和默认 Workspace 回填；version 12 增加 `calls.workspace_id`、Direct Call backfill、Workspace 活动索引和所有权 trigger。其他 `owner_id` 和任意未知历史版本不属于当前合同。

旧发行版已经把 version 9 记录为 `workspace-session-hierarchy` 时，migration runner 必须在 version 11 前执行 `009-workspace-to-project-compat.sql`。该兼容步骤在一个事务中把旧顶层 `workspaces` 表转换为 `projects`，把 Task/Session 所有权列和 `workspace:*` Project ID 转换为当前 Project 形式，替换旧索引，并把 version 9 名称更新为 `project-session-hierarchy`。转换失败必须整体回滚；不得通过删除或重建数据库绕过历史数据升级。

每个 migration 的全部 DDL/DML 与对应 `schema_migrations` 行必须在一个 SQLite 事务中提交。任一步失败时，该版本必须回滚到 migration 开始前的 schema 和数据状态。version 2 至 version 12 任一失败时，既有版本的数据和 schema 保持不变。下次启动必须可以重试失败版本。系统不得跳过失败 migration。如果 01 分册定义的 health-only listener 已经绑定，进程必须保持 health-only，且 `/health/ready` 返回 `503 MIGRATION_FAILED`。Scheduler 和业务 ingress 不得启动。

Migration 009 不能使用带非空默认值的 `ALTER TABLE ... ADD COLUMN ... REFERENCES`。SQLite 在启用 foreign key 时拒绝该形式。Migration 先添加 `tasks.project_id` 外键列，再回填 `project:default`。当前 Store 的所有 Task 写入口都显式写入 Project ID。

本次 Project schema 重命名是破坏式边界。已有 version 9 数据库如果没有 `projects` 表和 `project_id` 列，不执行旧字段兼容转换；启动时的 schema 校验直接返回 `MIGRATION_FAILED`。需要使用新的空数据库路径，旧数据库数据不会被自动保留。

DDL 中的 format 1 只用于无损读取兼容。当前 Runtime 没有导入或升级 format 1 的入口。Route 遇到 format 1 的可空字段时必须返回 `null`，不能把缺失摘要显示为已验证值。Format 2 Cache Plan 只写显式 Segment stability、Prefix Barrier 和 `prefix_reachable`。Cache Planner 不得读取旧 `volatile` 或 Dynamic Tail 字段作为 stability 输入。

核心 API 只允许通过 `PurgeArchivedTask` 执行物理删除。其他 Task、Agent、Message、Result 或 Artifact 删除请求必须拒绝。现有 `RESTRICT` 关系用于阻止删除仍被引用的对象。

## 16. Provider-hosted PTC Call storage

PTC nested Call 使用现有 `calls` 表和 Call 状态机。version 6 的 DDL 为：

```sql
ALTER TABLE calls
  ADD COLUMN parent_call_id TEXT REFERENCES calls(call_id) ON DELETE SET NULL;
CREATE INDEX calls_parent_call_id_idx ON calls(parent_call_id);
```

`parent_call_id IS NULL` 表示 direct/root Call；非空值必须指向同一 `attempt_id`、同一 Step 且 `requested_capability='programmatic_tool_run'` 的根 Call。Store 在 `CreateStreamCall` 事务中验证该关系，并同时写 `attempt_tool_ordinals`、partition 和 `calls`。

`YieldStepIfReady` 以 Step 内所有 Call 的 canonical `lifecycle_state=TERMINAL` 作为门槛，但只查询根 Call 写入 Assistant TurnGroup 和 Result ContextItem，并设置根 Call 的 `yielded_at`。canonical-to-legacy trigger 把旧 Call `state` shadow 投影为 `YIELDED`；canonical lifecycle 保持 `TERMINAL`。nested Result 不单独进入 Context。Call detail、Attempt detail 和分页仍可读取 nested Call 的审计记录。

Provider-hosted 根 Call 的 `program-output` 只能通过 `CompleteCall` 写入唯一规范化 Result。流结束前没有结果的 Provider Call 必须以 `MODEL_STREAM_FAILED` 终结；Recovery 不自动恢复或重试该 hosted program。

## 17. Canonical lifecycle authority and compatibility shadows

version 7 增加以下 canonical 列并完成历史 backfill；version 8 起它们是当前读写合同的权威：

| Legacy storage | Lifecycle projection |
|---|---|
| `runs.status` | `runs.state` + `runs.outcome` |
| `steps.status` | `steps.state` + `steps.outcome` |
| `model_attempts.status` | `model_attempts.state` + `model_attempts.outcome` |
| `calls.state` | `calls.lifecycle_state` + `calls.wait_reason` + `calls.outcome`；`calls.yielded_at` 保留 Yield 事实 |

Migration 008 删除 migration 007 的 legacy-to-canonical trigger，并创建八个 canonical-to-legacy `AFTER INSERT/UPDATE` trigger。Store guard、Snapshot、Recovery、Cancel、shutdown、Yield 和分页只依据 canonical 字段；`runs.status`、`steps.status`、`model_attempts.status` 和旧 `calls.state` 只由 trigger 维护并通过 summary 的 `status`/`legacy_state` 暴露。legacy-only UPDATE 不得改变 canonical 状态。

version 1 的 `calls` 表仍有引用旧 `state` 与 `outcome` 的 CHECK，SQLite 在 `AFTER` trigger 前执行该 CHECK。因此任何把 Call 改为 canonical `lifecycle_state='TERMINAL'` 的 statement 必须同时写 `state='COMPLETED'` 和非空 `outcome`；随后 trigger 根据 `yielded_at` 把 shadow 调整为 `COMPLETED` 或 `YIELDED`。非终态 Call 由 trigger 投影为 `WAITING_REVIEW|WAITING_USER|QUEUED|EXECUTING`。未来只有通过重建 `calls` 表移除旧 CHECK 后，才能删除这个同 statement shadow seed。
