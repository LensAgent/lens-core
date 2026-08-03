# 03 SQLite 与 Content Store

本册说明系统如何保存已提交状态、记录之间的关系和需要长期保留的正文。先看 Call 到 ContextEntry 的关系图。再读第 1-2 节，确认哪些代码可以访问数据库及其 PRAGMA。然后阅读 DDL、版本比较更新（CAS）、Content Store 和数据库升级（migration）。完整字段以 DDL 和表格为准。

#### Call、Result 和 ContextEntry 的关系

```mermaid
flowchart LR
    CALL["Call"] --> RESULT["Result"]
    RESULT --> PREP["PreparedResult"]
    PREP --> ENTRY["ContextEntry"]
    CALL --> CONTENT["Content Store<br>args · raw · effective bytes"]
    RESULT --> CONTENT
```

该图只表示记录之间的关系。只有 `Call.status` 决定 Call 是否进入终态。`Result`、`PreparedResult` 和 `ContextEntry` 通过引用连接。Content Store 只按字节去重，不得合并 role、trust、内容来源记录或生命周期。

## 1. 哪些代码可以访问数据库

Store Actor 独占一个 SQLite 连接。其他模块不得打开数据库、执行 SQL，也不得读取 WAL 文件。

Node 和 Bun 共用 `better-sqlite3`、DDL、PRAGMA 和 Store Command handler。v1 不使用 `node:sqlite` 或 `bun:sqlite`，因为这两种 API 会形成运行时分支。正常关闭数据库后，另一个受支持的运行时必须能打开同一数据库。

三级实现保留二级架构定义的 17 类记录。它只增加关联表、草稿表、数据库升级记录表和 Pairing Token verifier 表。这些辅助表不得改变业务状态转换规则。

| 二级记录 | SQLite 表 |
|---|---|
| `Resource` | `resources` |
| `ResourceRevision` | `resource_revisions` |
| `ConfigSnapshot` | `config_snapshots`、`config_snapshot_revisions` |
| `Agent` | `agents` |
| `Session` | `sessions` |
| `Message` | `messages` |
| `PendingMessage` | `pending_messages` |
| `ContextEntry` | `context_entries` |
| `Compaction` | `compactions`、`session_compactions` |
| `Run` | `runs` |
| `Step` | `steps` |
| `Call` | `calls` |
| `Result` | `results` |
| `PreparedResult` | `prepared_results` |
| `Artifact` | `artifacts` |
| `Content` | `contents` |
| `SecurityAuditEvent` | `security_audit_events` |

所有 ID 都使用 `crypto.randomUUID()` 生成小写 UUID。SQLite 时间使用 Unix epoch milliseconds。布尔值使用 `INTEGER CHECK(value IN (0,1))`。

## 2. PRAGMA

```sql
PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA temp_store = MEMORY;
PRAGMA busy_timeout = 5000;
PRAGMA wal_autocheckpoint = 0;
PRAGMA cache_size = -8192;
PRAGMA auto_vacuum = NONE;
PRAGMA secure_delete = OFF;
```

`synchronous=NORMAL` 是默认设置。切换到 `FULL` 只能改变突然断电时可以保留多少已提交数据，不得改变应用事务。

`secure_delete=OFF` 不表示系统可以保存凭据明文。Lens 不防御管理员或可以直接读取磁盘的人。如需确保设备上的已删除数据无法恢复，应使用磁盘加密，并由用户显式执行清理。

Store Query 必须在返回 Port 前完成读取并释放 statement。HTTP 序列化、SSE、文件传输和 Provider 调用不得持有 SQLite 读事务。备份和显式维护可以持有读事务，但必须限制持续时间，并监控它是否阻塞 checkpoint。

## 3. 核心 DDL

```sql
CREATE TABLE contents (
  content_id TEXT PRIMARY KEY,
  digest TEXT NOT NULL,
  byte_length INTEGER NOT NULL CHECK (byte_length >= 0),
  detected_media_type TEXT NOT NULL,
  storage_kind TEXT NOT NULL CHECK (storage_kind IN ('inline', 'file')),
  inline_bytes BLOB,
  file_path TEXT,
  created_at INTEGER NOT NULL,
  CHECK (
    (storage_kind = 'inline' AND inline_bytes IS NOT NULL AND file_path IS NULL) OR
    (storage_kind = 'file' AND inline_bytes IS NULL AND file_path IS NOT NULL)
  ),
  UNIQUE (digest, byte_length)
);

CREATE TABLE resources (
  resource_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN (
    'agent', 'capability', 'policy', 'model_route', 'review_route',
    'runtime_profile', 'context_profile', 'compaction_profile',
    'postprocess_profile', 'subagent_profile'
  )),
  active_revision_id TEXT,
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE resource_revisions (
  revision_id TEXT PRIMARY KEY,
  resource_id TEXT NOT NULL REFERENCES resources(resource_id),
  revision_no INTEGER NOT NULL CHECK (revision_no > 0),
  schema_version INTEGER NOT NULL CHECK (schema_version > 0),
  content_id TEXT NOT NULL REFERENCES contents(content_id),
  content_digest TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (resource_id, revision_no)
);

CREATE TABLE resource_drafts (
  draft_id TEXT PRIMARY KEY,
  resource_id TEXT NOT NULL REFERENCES resources(resource_id),
  base_revision INTEGER NOT NULL,
  patch_digest TEXT NOT NULL,
  content_id TEXT NOT NULL REFERENCES contents(content_id),
  validation_state TEXT NOT NULL CHECK (validation_state IN ('pending', 'valid', 'invalid', 'conflict', 'activated')),
  validation_error_content_id TEXT REFERENCES contents(content_id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE config_snapshots (
  snapshot_id TEXT PRIMARY KEY,
  revision_set_digest TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);

CREATE TABLE config_snapshot_revisions (
  snapshot_id TEXT NOT NULL REFERENCES config_snapshots(snapshot_id),
  resource_kind TEXT NOT NULL,
  resource_id TEXT NOT NULL REFERENCES resources(resource_id),
  revision_id TEXT NOT NULL REFERENCES resource_revisions(revision_id),
  ordinal INTEGER NOT NULL,
  PRIMARY KEY (snapshot_id, resource_kind, resource_id),
  UNIQUE (snapshot_id, ordinal)
);

CREATE TABLE agents (
  agent_id TEXT PRIMARY KEY,
  parent_agent_id TEXT REFERENCES agents(agent_id),
  agent_resource_id TEXT NOT NULL REFERENCES resources(resource_id),
  role_revision_id TEXT REFERENCES resource_revisions(revision_id),
  capability_snapshot_id TEXT NOT NULL REFERENCES config_snapshots(snapshot_id),
  delegated_execution_ceiling_id TEXT REFERENCES config_snapshots(snapshot_id),
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
  created_at INTEGER NOT NULL,
  CHECK (parent_agent_id IS NULL OR parent_agent_id <> agent_id)
);

CREATE TABLE sessions (
  session_id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL UNIQUE REFERENCES agents(agent_id),
  current_run_id TEXT,
  context_revision INTEGER NOT NULL DEFAULT 0 CHECK (context_revision >= 0),
  last_compaction_id TEXT,
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
  created_at INTEGER NOT NULL
);

CREATE TABLE messages (
  message_id TEXT PRIMARY KEY,
  origin TEXT NOT NULL CHECK (origin IN ('user', 'agent', 'broadcast', 'system')),
  origin_agent_id TEXT REFERENCES agents(agent_id),
  producer_call_id TEXT,
  content_id TEXT NOT NULL REFERENCES contents(content_id),
  ingress_trust TEXT NOT NULL CHECK (ingress_trust IN ('trusted', 'untrusted', 'tainted')),
  created_at INTEGER NOT NULL,
  CHECK (
    origin NOT IN ('agent', 'broadcast') OR
    (origin_agent_id IS NOT NULL AND producer_call_id IS NOT NULL)
  )
);

CREATE TABLE pending_messages (
  pending_message_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(session_id),
  pending_seq INTEGER NOT NULL CHECK (pending_seq > 0),
  message_id TEXT NOT NULL REFERENCES messages(message_id),
  created_at INTEGER NOT NULL,
  UNIQUE (session_id, pending_seq)
);

CREATE TABLE context_entries (
  context_entry_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(session_id),
  ordinal INTEGER NOT NULL CHECK (ordinal > 0),
  kind TEXT NOT NULL CHECK (kind IN (
    'system', 'user', 'agent_message', 'assistant',
    'call_request', 'call_result', 'memory', 'compaction'
  )),
  content_id TEXT REFERENCES contents(content_id),
  ref_type TEXT CHECK (ref_type IN ('message', 'call', 'prepared_result', 'compaction')),
  ref_id TEXT,
  effective_trust TEXT NOT NULL CHECK (effective_trust IN ('trusted', 'untrusted', 'tainted')),
  visibility TEXT NOT NULL CHECK (visibility IN ('included', 'excluded')),
  created_at INTEGER NOT NULL,
  CHECK (
    (content_id IS NOT NULL AND ref_type IS NULL AND ref_id IS NULL) OR
    (content_id IS NULL AND ref_type IS NOT NULL AND ref_id IS NOT NULL)
  ),
  UNIQUE (session_id, ordinal)
);

CREATE TABLE compactions (
  compaction_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(session_id),
  summary_content_id TEXT NOT NULL REFERENCES contents(content_id),
  cutoff_ordinal INTEGER NOT NULL CHECK (cutoff_ordinal > 0),
  source_range_digest TEXT NOT NULL,
  compaction_profile_revision_id TEXT NOT NULL REFERENCES resource_revisions(revision_id),
  capability_snapshot_id TEXT NOT NULL REFERENCES config_snapshots(snapshot_id),
  created_at INTEGER NOT NULL
);

CREATE TABLE session_compactions (
  session_id TEXT NOT NULL REFERENCES sessions(session_id),
  compaction_id TEXT NOT NULL REFERENCES compactions(compaction_id),
  context_entry_id TEXT NOT NULL REFERENCES context_entries(context_entry_id),
  valid INTEGER NOT NULL CHECK (valid IN (0, 1)),
  PRIMARY KEY (session_id, compaction_id)
);

CREATE TABLE runs (
  run_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(session_id),
  status TEXT NOT NULL CHECK (status IN (
    'READY', 'RUNNING', 'WAITING', 'COMPLETED',
    'FAILED', 'CANCELLED', 'INTERRUPTED'
  )),
  scheduling_state TEXT NOT NULL CHECK (scheduling_state IN ('ACTIVE', 'PAUSED')),
  current_step_id TEXT,
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE steps (
  step_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id),
  ordinal INTEGER NOT NULL CHECK (ordinal > 0),
  prompt_start_ordinal INTEGER NOT NULL,
  prompt_end_ordinal INTEGER NOT NULL,
  prompt_digest TEXT NOT NULL,
  prompt_manifest_content_id TEXT NOT NULL REFERENCES contents(content_id),
  step_config_snapshot_id TEXT NOT NULL REFERENCES config_snapshots(snapshot_id),
  capability_snapshot_id TEXT NOT NULL REFERENCES config_snapshots(snapshot_id),
  assistant_context_entry_id TEXT REFERENCES context_entries(context_entry_id),
  status TEXT NOT NULL CHECK (status IN (
    'MODEL_RUNNING', 'WAITING_CALLS', 'COMPLETED',
    'FAILED', 'CANCELLED', 'INTERRUPTED'
  )),
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (run_id, ordinal),
  CHECK (prompt_end_ordinal >= prompt_start_ordinal)
);

CREATE TABLE calls (
  call_id TEXT PRIMARY KEY,
  step_id TEXT REFERENCES steps(step_id),
  session_id TEXT REFERENCES sessions(session_id),
  authenticated_client_id TEXT,
  client_request_id TEXT,
  call_ordinal INTEGER,
  source TEXT NOT NULL CHECK (source IN ('user', 'llm')),
  capability_revision_id TEXT REFERENCES resource_revisions(revision_id),
  args_content_id TEXT NOT NULL REFERENCES contents(content_id),
  pre_resolution_request_digest TEXT,
  stable_input_digest TEXT,
  resolved_target_digest TEXT,
  review_envelope_digest TEXT,
  call_config_snapshot_id TEXT NOT NULL REFERENCES config_snapshots(snapshot_id),
  postprocess_profile_revision_id TEXT REFERENCES resource_revisions(revision_id),
  required_access TEXT CHECK (required_access IN ('Read Only', 'Workspace', 'External', 'Full Access')),
  policy_decision TEXT,
  review_decision TEXT,
  approval_expires_at INTEGER,
  status TEXT NOT NULL CHECK (status IN (
    'PENDING_REVIEW', 'WAITING_USER', 'READY', 'EXECUTING',
    'SUCCEEDED', 'FAILED', 'DENIED', 'EXPIRED',
    'CANCELLED', 'INTERRUPTED'
  )),
  outcome_unknown INTEGER NOT NULL DEFAULT 0 CHECK (outcome_unknown IN (0, 1)),
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (
    (source = 'llm' AND step_id IS NOT NULL AND call_ordinal IS NOT NULL AND
      authenticated_client_id IS NULL AND client_request_id IS NULL) OR
    (source = 'user' AND step_id IS NULL AND call_ordinal IS NULL AND
      authenticated_client_id IS NOT NULL AND client_request_id IS NOT NULL)
  )
);

CREATE TABLE results (
  result_id TEXT PRIMARY KEY,
  call_id TEXT NOT NULL REFERENCES calls(call_id),
  outcome TEXT NOT NULL,
  raw_content_id TEXT REFERENCES contents(content_id),
  late_digest TEXT,
  late_byte_length INTEGER,
  late INTEGER NOT NULL CHECK (late IN (0, 1)),
  created_at INTEGER NOT NULL,
  UNIQUE (call_id, late),
  CHECK (late_byte_length IS NULL OR late_byte_length >= 0)
);

CREATE TABLE prepared_results (
  prepared_result_id TEXT PRIMARY KEY,
  result_id TEXT NOT NULL REFERENCES results(result_id),
  postprocess_profile_revision_id TEXT NOT NULL REFERENCES resource_revisions(revision_id),
  pipeline_version INTEGER NOT NULL CHECK (pipeline_version > 0),
  effective_content_id TEXT NOT NULL REFERENCES contents(content_id),
  trust TEXT NOT NULL CHECK (trust IN ('untrusted', 'tainted')),
  provenance_content_id TEXT NOT NULL REFERENCES contents(content_id),
  created_at INTEGER NOT NULL,
  UNIQUE (result_id, postprocess_profile_revision_id, pipeline_version)
);

CREATE TABLE artifacts (
  artifact_id TEXT PRIMARY KEY,
  content_id TEXT NOT NULL REFERENCES contents(content_id),
  name TEXT NOT NULL,
  declared_media_type TEXT NOT NULL,
  classification TEXT NOT NULL,
  result_id TEXT REFERENCES results(result_id),
  step_id TEXT REFERENCES steps(step_id),
  message_id TEXT REFERENCES messages(message_id),
  created_at INTEGER NOT NULL,
  CHECK (
    (result_id IS NOT NULL) + (step_id IS NOT NULL) + (message_id IS NOT NULL) = 1
  )
);

CREATE TABLE security_audit_events (
  audit_event_id TEXT PRIMARY KEY,
  occurred_at INTEGER NOT NULL,
  event_type TEXT NOT NULL,
  actor_source TEXT NOT NULL,
  actor_ref TEXT,
  subject_type TEXT,
  subject_id TEXT,
  decision TEXT,
  request_digest TEXT,
  details_content_id TEXT REFERENCES contents(content_id),
  correlation_id TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE authenticated_clients (
  authenticated_client_id TEXT PRIMARY KEY,
  auth_revision INTEGER NOT NULL DEFAULT 0 CHECK (auth_revision >= 0),
  revoked_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE pairing_tokens (
  token_id TEXT PRIMARY KEY,
  verifier BLOB NOT NULL,
  authenticated_client_id TEXT NOT NULL REFERENCES authenticated_clients(authenticated_client_id),
  created_by_client_id TEXT REFERENCES authenticated_clients(authenticated_client_id),
  label TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  revision INTEGER NOT NULL DEFAULT 0,
  CHECK (expires_at > created_at)
);

CREATE TABLE schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  digest TEXT NOT NULL,
  applied_at INTEGER NOT NULL
);
```

`sessions.current_run_id`、`sessions.last_compaction_id`、`runs.current_step_id`、`messages.producer_call_id` 和 `context_entries.ref_id` 会引用稍后创建的记录。Store Command 必须在事务内验证这些引用。数据库升级不得为这些字段创建循环外键，否则部分写入顺序将无法执行。

## 4. 索引

```sql
CREATE UNIQUE INDEX ux_calls_llm_owner
  ON calls(step_id, call_ordinal)
  WHERE source = 'llm';

CREATE UNIQUE INDEX ux_calls_direct_key
  ON calls(authenticated_client_id, client_request_id)
  WHERE source = 'user';

CREATE INDEX ix_calls_gate_expiry
  ON calls(status, approval_expires_at)
  WHERE status = 'WAITING_USER';

CREATE INDEX ix_calls_step_status
  ON calls(step_id, status, call_ordinal);

CREATE INDEX ix_runs_session_status
  ON runs(session_id, status);

CREATE INDEX ix_pending_session_seq
  ON pending_messages(session_id, pending_seq);

CREATE INDEX ix_context_session_ordinal
  ON context_entries(session_id, ordinal);

CREATE INDEX ix_agents_parent
  ON agents(parent_agent_id);

CREATE INDEX ix_results_call_late
  ON results(call_id, late);

CREATE INDEX ix_audit_occurred
  ON security_audit_events(occurred_at, audit_event_id);

CREATE INDEX ix_audit_subject
  ON security_audit_events(subject_type, subject_id, occurred_at);

CREATE INDEX ix_pairing_token_expiry
  ON pairing_tokens(expires_at)
  WHERE revoked_at IS NULL;

CREATE INDEX ix_authenticated_clients_active
  ON authenticated_clients(authenticated_client_id, auth_revision)
  WHERE revoked_at IS NULL;
```

索引只服务状态机、Snapshot、到期处理和审计查询。新增索引前，开发者必须用真实查询计划证明查询会受益，并测量新增索引造成的磁盘写入量。

## 5. 不可变记录

以下表只允许 INSERT 和 SELECT：

- `resource_revisions`
- `config_snapshots`
- `config_snapshot_revisions`
- `messages`
- `compactions`
- `contents`
- `prepared_results`
- `security_audit_events`

Store Query 层不得导出这些表的 UPDATE 或 DELETE 语句。SecurityAuditEvent 还使用触发器阻止应用层更新和删除：

```sql
CREATE TRIGGER security_audit_no_update
BEFORE UPDATE ON security_audit_events
BEGIN
  SELECT RAISE(ABORT, 'security_audit_event_is_append_only');
END;

CREATE TRIGGER security_audit_no_delete
BEFORE DELETE ON security_audit_events
BEGIN
  SELECT RAISE(ABORT, 'security_audit_event_is_append_only');
END;
```

管理员仍然可以替换数据库或数据库升级文件。因此，该触发器不能证明管理员没有修改记录。

## 6. 通过版本比较更新记录（CAS）

可变对象使用以下 SQL 模式：

```sql
UPDATE calls
SET status = :next_status,
    revision = revision + 1,
    updated_at = :now
WHERE call_id = :call_id
  AND status = :expected_status
  AND revision = :expected_revision;
```

如果 `changes !== 1`，Command 必须回滚并返回版本冲突。Command 不得读取新状态后静默重试。调用方必须重新读取 Snapshot。

## 7. SecurityAuditEvent 校验

`packages/contracts` 为每种 `event_type` 定义独立的 TypeBox Schema。Store handler 必须在开启写事务前选择 Schema。事务内必须写入同一个已校验事件。

| 事件组 | 必填字段 |
|---|---|
| 认证结果 | `actor_source`、`decision`、`request_digest`、`correlation_id` |
| Token 生命周期 | `actor_ref`、`subject_type=pairing_token`、`subject_id`、`decision`、`correlation_id` |
| 安全拒绝 | `actor_source`、`decision=denied`、`request_digest`、`correlation_id` |
| 关键状态 | `actor_source`、`subject_type`、`subject_id`、`decision`、`correlation_id` |

如果审计 Schema 校验或 INSERT 失败，相关状态事务必须回滚。审计内容不得包含 Cookie、Authorization Header、Token 明文、secret、完整 Prompt 或完整 Result。

## 8. Content Store

### 8.1 PutContent

`PutContent(bytes, declaredType)` 必须按以下步骤执行：

1. 计算 SHA-256 和 byte length。
2. 检测媒体类型。
3. 按摘要值和长度查询 Content。
4. 命中时返回原 `content_id`。
5. 小于 inline 阈值时，插入 `inline_bytes`。
6. 大于阈值时，写入同卷临时文件。
7. 对临时文件执行 flush。
8. 通过一次不可分割的文件系统重命名操作移到摘要路径。
9. 插入指向相对路径的 Content 行。

默认 inline 阈值为 64 KiB。该阈值属于启动配置。修改阈值时，系统不得迁移既有 Content。

大文件存放在 `objects/sha256/ab/cd/<digest>`。数据库只保存相对路径。Content Store 必须拒绝访问对象目录之外的路径，也必须拒绝符号链接。

如果文件已重命名，但进程在数据库插入前崩溃，系统会留下没有对应行的文件。启动维护扫描可以删除超过宽限期的此类文件。数据库不得提交指向不存在文件的 Content 行。

如果发生正常失败、CAS 冲突或批次回滚，Content Store 必须尽力删除本次创建的临时文件和无行对象。如果删除失败，系统记录内存指标，并在下次启动时再次处理该对象。

`PutContents(inputs)` 必须先计算全部摘要并准备文件，再用一个短事务插入全部尚不存在的 Content 行。`CommitModelOutput`、Result 后处理和批量 Artifact 必须优先使用该接口。如果任一 Content 已存在，批次必须复用原行。

### 8.2 读取

读取 Content 时必须验证 `byte_length`。安全下载可以支持 Range。在数据进入 Provider、Worker 或 Result Pipeline 前，调用方还必须执行对应的大小限制。

Content 去重只能复用字节。业务表分别保存 role、trust、内容来源记录、文件名和生命周期。

### 8.3 清理

系统不维护同步 `ref_count`。低频维护命令检查全部业务引用。该命令只能删除超过宽限期且没有任何记录引用的 Content 和 Message。

通用引用清理默认不自动运行。用户或空闲维护窗口必须显式触发清理。清理必须使用小批次，避免长写事务。

启动时的无引用文件扫描不属于通用清理。每次启动只能扫描规定数量的对象目录项，并删除超过宽限期且没有对应 Content 行的文件。扫描过程保存当前位置。后续空闲窗口必须从该位置继续扫描，直到完成一轮。

## 9. WAL 与写入控制

- Streaming token、进度和心跳不写 SQLite。
- Lens 默认不创建普通日志文件。
- Assistant 和全部 Call 在一次 `CommitModelOutput` 提交。
- 同一步 Result 在 Finalizer 中一次进入 Context。
- 相同正文、PreparedResult 和 ConfigSnapshot 必须复用。
- WAL 软阈值默认为 64 MiB。达到阈值后调度一次 `wal_checkpoint(PASSIVE)`，两次尝试至少间隔 30 秒。
- `PASSIVE` 被读者阻塞时，按 1、2、5、10 分钟退避。系统不得在每次写入后重复 checkpoint。
- 没有活动读事务且 Store 队列为空时，空闲维护可以执行有界 `TRUNCATE` checkpoint。正常关闭也执行一次。
- WAL 硬阈值默认为 256 MiB。达到阈值后进入 `store_pressure`。Scheduler 停止派发新工作，Access 拒绝新的写请求。Store 仍接受终态、Cancel 和 Recovery Command。
- 读者释放后，Store 必须先执行 `TRUNCATE` checkpoint，再退出 `store_pressure`。软硬阈值属于启动配置，发布基准可以下调。
- `VACUUM` 只由显式维护执行。
- 数据库升级不得在正常请求期间执行。

Store Actor 暴露 WAL 大小、事务时间、checkpoint 页数、busy frame、退避状态和 Content 命中率指标。系统不得按请求为这些指标写盘。

## 10. 数据库升级（Migration）

每个数据库升级文件都包含单调递增的版本号、名称和 SHA-256。启动时，系统必须比对 `schema_migrations.digest`。

- 新的数据库升级必须与当前二进制的启动过程兼容。
- 数据库升级只能在尚未接受请求的启动阶段执行。
- 数据库升级失败时，HTTP Listener 不得启动。
- 已应用的数据库升级文件发生变化时，启动必须失败。
- 自动 downgrade 不在 v1 范围内。
- 备份使用 SQLite Online Backup API，并由用户显式触发。
