PRAGMA foreign_keys = ON;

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
  agent_seq_high_water INTEGER NOT NULL DEFAULT 0 CHECK (agent_seq_high_water BETWEEN 0 AND 9007199254740991),
  archived_at TEXT,
  purge_after TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision BETWEEN 0 AND 9007199254740991)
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
  created_seq INTEGER NOT NULL CHECK (created_seq BETWEEN 1 AND 9007199254740991),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision BETWEEN 0 AND 9007199254740991),
  CHECK (is_subagent IN (0, 1))
) STRICT;

CREATE TABLE agent_sessions (
  session_id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL UNIQUE REFERENCES agents(agent_id) ON DELETE CASCADE,
  pending_seq_high_water INTEGER NOT NULL DEFAULT 0 CHECK (pending_seq_high_water BETWEEN 0 AND 9007199254740991),
  context_ordinal_high_water INTEGER NOT NULL DEFAULT 0 CHECK (context_ordinal_high_water BETWEEN 0 AND 9007199254740991),
  context_revision INTEGER NOT NULL DEFAULT 0 CHECK (context_revision BETWEEN 0 AND 9007199254740991),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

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
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision BETWEEN 0 AND 9007199254740991),
  CHECK (
    (client_id IS NULL AND client_request_id IS NULL AND client_request_digest IS NULL)
    OR (origin = 'user' AND client_id IS NOT NULL
      AND client_request_id IS NOT NULL AND client_request_digest IS NOT NULL)
  )
) STRICT;

CREATE TABLE pending_messages (
  pending_message_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES agent_sessions(session_id) ON DELETE CASCADE,
  message_id TEXT NOT NULL UNIQUE REFERENCES messages(message_id) ON DELETE CASCADE,
  pending_seq INTEGER NOT NULL CHECK (pending_seq BETWEEN 1 AND 9007199254740991),
  created_at TEXT NOT NULL,
  UNIQUE (session_id, pending_seq)
) STRICT;

CREATE TABLE runs (
  run_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES agent_sessions(session_id) ON DELETE CASCADE,
  retry_of_run_id TEXT UNIQUE REFERENCES runs(run_id) ON DELETE RESTRICT,
  goal_message_ids_json TEXT NOT NULL DEFAULT '[]',
  initial_step_pending INTEGER NOT NULL DEFAULT 0 CHECK (initial_step_pending IN (0, 1)),
  tool_continuation_pending INTEGER NOT NULL DEFAULT 0 CHECK (tool_continuation_pending IN (0, 1)),
  status TEXT NOT NULL CHECK (status IN (
    'READY', 'RUNNING', 'WAITING', 'COMPLETED', 'FAILED', 'CANCELLED', 'INTERRUPTED'
  )),
  created_at TEXT NOT NULL,
  started_at TEXT,
  ended_at TEXT,
  error_code TEXT,
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision BETWEEN 0 AND 9007199254740991)
) STRICT;

CREATE TABLE steps (
  step_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  step_ordinal INTEGER NOT NULL CHECK (step_ordinal BETWEEN 1 AND 9007199254740991),
  status TEXT NOT NULL CHECK (status IN (
    'MODEL_STREAMING', 'WAITING_CALLS', 'COMPLETED', 'FAILED', 'CANCELLED', 'INTERRUPTED'
  )),
  model TEXT NOT NULL,
  model_reasoning_effort TEXT NOT NULL,
  input_message_ids_json TEXT NOT NULL,
  goal_message_ids_json TEXT NOT NULL,
  context_revision_at_start INTEGER NOT NULL CHECK (context_revision_at_start BETWEEN 0 AND 9007199254740991),
  context_high_water INTEGER NOT NULL CHECK (context_high_water BETWEEN 0 AND 9007199254740991),
  assistant_message_id TEXT REFERENCES messages(message_id) ON DELETE SET NULL,
  reactive_compaction_attempted INTEGER NOT NULL DEFAULT 0 CHECK (reactive_compaction_attempted IN (0, 1)),
  attempt_ordinal_high_water INTEGER NOT NULL DEFAULT 0 CHECK (attempt_ordinal_high_water BETWEEN 0 AND 9007199254740991),
  stream_closed INTEGER NOT NULL DEFAULT 0 CHECK (stream_closed IN (0, 1)),
  created_at TEXT NOT NULL,
  stream_closed_at TEXT,
  ended_at TEXT,
  error_code TEXT,
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision BETWEEN 0 AND 9007199254740991),
  UNIQUE (run_id, step_ordinal)
) STRICT;

CREATE TABLE message_ingress_requests (
  client_id TEXT NOT NULL,
  client_request_id TEXT NOT NULL,
  request_digest TEXT NOT NULL,
  message_id TEXT NOT NULL UNIQUE REFERENCES messages(message_id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES agent_sessions(session_id) ON DELETE CASCADE,
  pending_seq INTEGER NOT NULL CHECK (pending_seq BETWEEN 1 AND 9007199254740991),
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (client_id, client_request_id),
  UNIQUE (session_id, pending_seq)
) STRICT;

CREATE TABLE model_attempts (
  attempt_id TEXT PRIMARY KEY,
  attempt_kind TEXT NOT NULL CHECK (attempt_kind IN ('agent', 'compaction')),
  session_id TEXT NOT NULL REFERENCES agent_sessions(session_id) ON DELETE CASCADE,
  step_id TEXT REFERENCES steps(step_id) ON DELETE CASCADE,
  operation_id TEXT,
  operation_purpose TEXT CHECK (operation_purpose IS NULL OR operation_purpose IN (
    'manual', 'automatic', 'reactive', 'fork'
  )),
  operation_run_id TEXT REFERENCES runs(run_id) ON DELETE CASCADE,
  operation_step_id TEXT REFERENCES steps(step_id) ON DELETE CASCADE,
  attempt_ordinal INTEGER NOT NULL CHECK (attempt_ordinal BETWEEN 1 AND 9007199254740991),
  status TEXT NOT NULL CHECK (status IN (
    'PREPARED', 'STREAMING', 'COMPLETED', 'FAILED', 'CANCELLED', 'INTERRUPTED'
  )),
  reason TEXT NOT NULL CHECK (reason IN (
    'initial', 'provider_retry', 'fallback', 'reactive_compaction'
  )),
  model_reference TEXT NOT NULL,
  model_reasoning_effort TEXT NOT NULL,
  context_revision INTEGER NOT NULL CHECK (context_revision BETWEEN 0 AND 9007199254740991),
  context_high_water INTEGER NOT NULL CHECK (context_high_water BETWEEN 0 AND 9007199254740991),
  preparation_metadata_version INTEGER NOT NULL DEFAULT 2 CHECK (preparation_metadata_version IN (1, 2)),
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
  provider_input_tokens INTEGER CHECK (provider_input_tokens IS NULL OR provider_input_tokens >= 0),
  provider_output_tokens INTEGER CHECK (provider_output_tokens IS NULL OR provider_output_tokens >= 0),
  provider_context_window_tokens INTEGER CHECK (
    provider_context_window_tokens IS NULL OR provider_context_window_tokens > 0
  ),
  content_started_at TEXT,
  call_ordinal_high_water INTEGER NOT NULL DEFAULT 0 CHECK (call_ordinal_high_water BETWEEN 0 AND 9007199254740991),
  partition_ordinal_high_water INTEGER NOT NULL DEFAULT 0 CHECK (partition_ordinal_high_water BETWEEN 0 AND 9007199254740991),
  created_at TEXT NOT NULL,
  started_at TEXT,
  ended_at TEXT,
  error_code TEXT,
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision BETWEEN 0 AND 9007199254740991),
  UNIQUE (step_id, attempt_ordinal),
  UNIQUE (attempt_kind, operation_id, attempt_ordinal),
  CHECK (
    (attempt_kind = 'agent' AND step_id IS NOT NULL AND operation_id IS NULL
      AND operation_purpose IS NULL AND operation_run_id IS NULL
      AND operation_step_id IS NULL
      AND schema_manifest_digest IS NOT NULL
      AND reason IN ('initial', 'provider_retry', 'fallback', 'reactive_compaction')
      AND ((preparation_metadata_version = 1 AND tool_order_digest IS NULL)
        OR (preparation_metadata_version = 2 AND tool_order_digest IS NOT NULL)))
    OR
    (attempt_kind = 'compaction' AND step_id IS NULL AND operation_id IS NOT NULL
      AND operation_purpose IS NOT NULL
      AND operation_purpose IN ('manual', 'automatic', 'reactive', 'fork')
      AND reason IN ('initial', 'provider_retry', 'fallback')
      AND ((attempt_ordinal = 1 AND reason = 'initial')
        OR (attempt_ordinal > 1 AND reason IN ('provider_retry', 'fallback')))
      AND ((operation_purpose = 'automatic' AND operation_run_id IS NOT NULL AND operation_step_id IS NULL)
        OR (operation_purpose = 'reactive' AND operation_run_id IS NOT NULL AND operation_step_id IS NOT NULL)
        OR (operation_purpose IN ('manual', 'fork') AND operation_run_id IS NULL AND operation_step_id IS NULL))
      AND schema_manifest_digest IS NULL AND tool_order_digest IS NULL)
  ),
  CHECK (
    (preparation_metadata_version = 1
      AND source_digest IS NULL AND profile_id IS NULL AND profile_version IS NULL
      AND profile_digest IS NULL AND provider_request_digest IS NULL
      AND preparation_digest IS NULL AND preparation_metadata_json IS NULL)
    OR
    (preparation_metadata_version = 2
      AND source_digest IS NOT NULL AND profile_id IS NOT NULL AND profile_version IS NOT NULL
      AND profile_digest IS NOT NULL AND provider_request_digest IS NOT NULL
      AND preparation_digest IS NOT NULL AND preparation_metadata_json IS NOT NULL
      AND provider_cache_json IS NOT NULL)
  ),
  CHECK (
    (provider_input_tokens IS NULL AND provider_output_tokens IS NULL
      AND provider_context_window_tokens IS NULL)
    OR (provider_input_tokens IS NOT NULL AND provider_output_tokens IS NOT NULL
      AND provider_context_window_tokens IS NOT NULL)
  )
) STRICT;

CREATE TABLE attempt_capability_schemas (
  attempt_id TEXT NOT NULL REFERENCES model_attempts(attempt_id) ON DELETE CASCADE,
  schema_ordinal INTEGER NOT NULL CHECK (schema_ordinal BETWEEN 1 AND 9007199254740991),
  capability_id TEXT NOT NULL,
  definition_digest TEXT NOT NULL,
  definition_json TEXT NOT NULL,
  PRIMARY KEY (attempt_id, capability_id),
  UNIQUE (attempt_id, schema_ordinal)
) STRICT;

CREATE TABLE call_partitions (
  partition_id TEXT PRIMARY KEY,
  step_id TEXT NOT NULL REFERENCES steps(step_id) ON DELETE CASCADE,
  attempt_id TEXT NOT NULL REFERENCES model_attempts(attempt_id) ON DELETE CASCADE,
  partition_ordinal INTEGER NOT NULL CHECK (partition_ordinal BETWEEN 1 AND 9007199254740991),
  kind TEXT NOT NULL CHECK (kind IN ('parallel', 'serial')),
  is_closed INTEGER NOT NULL DEFAULT 0 CHECK (is_closed IN (0, 1)),
  started_at TEXT,
  completed_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (attempt_id, partition_ordinal)
) STRICT;

CREATE TABLE calls (
  call_id TEXT PRIMARY KEY,
  session_id TEXT REFERENCES sessions(session_id) ON DELETE RESTRICT,
  step_id TEXT REFERENCES steps(step_id) ON DELETE CASCADE,
  attempt_id TEXT REFERENCES model_attempts(attempt_id) ON DELETE CASCADE,
  partition_id TEXT REFERENCES call_partitions(partition_id) ON DELETE CASCADE,
  call_ordinal INTEGER CHECK (call_ordinal IS NULL OR call_ordinal BETWEEN 1 AND 9007199254740991),
  provider_call_id TEXT,
  source TEXT NOT NULL CHECK (source IN ('user', 'llm')),
  requested_capability TEXT NOT NULL,
  capability_id TEXT,
  capability_definition_digest TEXT,
  arguments_json TEXT,
  policy_value TEXT CHECK (policy_value IS NULL OR policy_value IN (
    'read_only', 'workspace_write', 'external', 'ask', 'auto_approve', 'full_access'
  )),
  effect_scope TEXT CHECK (effect_scope IS NULL OR effect_scope IN (
    'read_only', 'workspace_write', 'external', 'full'
  )),
  concurrency_json TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN (
    'WAITING_REVIEW', 'WAITING_USER', 'QUEUED', 'EXECUTING', 'COMPLETED', 'YIELDED'
  )),
  auto_review_passed INTEGER CHECK (auto_review_passed IS NULL OR auto_review_passed IN (0, 1)),
  outcome TEXT CHECK (outcome IS NULL OR outcome IN ('success', 'failed', 'cancelled', 'interrupted')),
  outcome_unknown INTEGER NOT NULL DEFAULT 0 CHECK (outcome_unknown IN (0, 1)),
  error_code TEXT,
  client_id TEXT,
  client_request_id TEXT,
  client_request_digest TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  completed_at TEXT,
  yielded_at TEXT,
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision BETWEEN 0 AND 9007199254740991),
  UNIQUE (attempt_id, call_ordinal, provider_call_id, call_id),
  CHECK (
    (state IN ('WAITING_REVIEW', 'WAITING_USER', 'QUEUED', 'EXECUTING') AND outcome IS NULL)
    OR (state IN ('COMPLETED', 'YIELDED') AND outcome IS NOT NULL)
  ),
  CHECK (
    (source = 'llm' AND step_id IS NOT NULL AND attempt_id IS NOT NULL
      AND partition_id IS NOT NULL AND call_ordinal IS NOT NULL
      AND provider_call_id IS NOT NULL AND length(provider_call_id) > 0
      AND client_id IS NULL AND client_request_id IS NULL AND client_request_digest IS NULL)
    OR
    (source = 'user' AND step_id IS NULL AND attempt_id IS NULL
      AND partition_id IS NULL AND call_ordinal IS NULL AND provider_call_id IS NULL
      AND session_id IS NOT NULL
      AND client_id IS NOT NULL AND client_request_id IS NOT NULL AND client_request_digest IS NOT NULL)
  ),
  CHECK ((source = 'llm' AND session_id IS NULL) OR source = 'user'),
  CHECK (
    (capability_id IS NOT NULL AND capability_definition_digest IS NOT NULL)
    OR (source = 'llm' AND error_code IS NOT NULL)
  ),
  CHECK (
    (policy_value = 'auto_approve' AND source = 'llm'
      AND ((state = 'WAITING_REVIEW' AND auto_review_passed IS NULL)
        OR (state <> 'WAITING_REVIEW' AND auto_review_passed IS NOT NULL)))
    OR ((policy_value IS NULL OR policy_value <> 'auto_approve') AND state <> 'WAITING_REVIEW'
      AND auto_review_passed IS NULL)
  ),
  CHECK (auto_review_passed IS NULL OR auto_review_passed = 0
    OR state IN ('QUEUED', 'EXECUTING', 'COMPLETED', 'YIELDED')),
  CHECK (source = 'llm' OR state <> 'YIELDED')
) STRICT;

CREATE TABLE attempt_tool_ordinals (
  attempt_id TEXT NOT NULL REFERENCES model_attempts(attempt_id) ON DELETE CASCADE,
  tool_ordinal INTEGER NOT NULL CHECK (tool_ordinal BETWEEN 1 AND 9007199254740991),
  provider_call_id TEXT NOT NULL,
  disposition TEXT NOT NULL CHECK (disposition IN ('call', 'incomplete')),
  call_id TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (attempt_id, tool_ordinal),
  UNIQUE (attempt_id, provider_call_id),
  UNIQUE (call_id),
  FOREIGN KEY (attempt_id, tool_ordinal, provider_call_id, call_id)
    REFERENCES calls(attempt_id, call_ordinal, provider_call_id, call_id) ON DELETE CASCADE,
  CHECK ((disposition = 'call' AND call_id IS NOT NULL)
    OR (disposition = 'incomplete' AND call_id IS NULL))
) STRICT;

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
  ordinal INTEGER NOT NULL CHECK (ordinal BETWEEN 1 AND 9007199254740991),
  PRIMARY KEY (result_id, artifact_id),
  UNIQUE (result_id, ordinal)
) STRICT;

CREATE TABLE context_turn_groups (
  turn_group_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES agent_sessions(session_id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('singleton', 'assistant_turn', 'compaction', 'side_effect_ledger')),
  state TEXT NOT NULL CHECK (state IN ('OPEN', 'COMPLETE', 'ABORTED')),
  created_at TEXT NOT NULL,
  completed_at TEXT,
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision BETWEEN 0 AND 9007199254740991)
) STRICT;

CREATE TABLE context_items (
  context_item_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES agent_sessions(session_id) ON DELETE CASCADE,
  turn_group_id TEXT NOT NULL REFERENCES context_turn_groups(turn_group_id) ON DELETE CASCADE,
  turn_group_ordinal INTEGER NOT NULL CHECK (turn_group_ordinal BETWEEN 1 AND 9007199254740991),
  ordinal INTEGER NOT NULL CHECK (ordinal BETWEEN 1 AND 9007199254740991),
  kind TEXT NOT NULL CHECK (kind IN ('message', 'result', 'artifact', 'compaction')),
  message_id TEXT REFERENCES messages(message_id) ON DELETE RESTRICT,
  result_id TEXT REFERENCES results(result_id) ON DELETE RESTRICT,
  artifact_id TEXT REFERENCES artifacts(artifact_id) ON DELETE RESTRICT,
  visible INTEGER NOT NULL DEFAULT 1 CHECK (visible IN (0, 1)),
  created_at TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision BETWEEN 0 AND 9007199254740991),
  UNIQUE (session_id, ordinal),
  UNIQUE (turn_group_id, turn_group_ordinal),
  CHECK (kind <> 'compaction' OR visible = 1),
  CHECK (
    (kind IN ('message', 'compaction') AND message_id IS NOT NULL AND result_id IS NULL AND artifact_id IS NULL)
    OR (kind = 'result' AND message_id IS NULL AND result_id IS NOT NULL AND artifact_id IS NULL)
    OR (kind = 'artifact' AND message_id IS NULL AND result_id IS NULL AND artifact_id IS NOT NULL)
  )
) STRICT;

CREATE TABLE context_overrides (
  context_override_id TEXT PRIMARY KEY,
  turn_group_id TEXT NOT NULL REFERENCES context_turn_groups(turn_group_id) ON DELETE CASCADE,
  target_kind TEXT NOT NULL CHECK (target_kind IN ('turn_group', 'context_item', 'message_part', 'call')),
  target_key TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('replace', 'append_note')),
  body_text TEXT NOT NULL,
  source_digest TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision BETWEEN 0 AND 9007199254740991),
  UNIQUE (turn_group_id, target_kind, target_key)
) STRICT;

CREATE TABLE attempt_side_effect_ledgers (
  attempt_id TEXT PRIMARY KEY REFERENCES model_attempts(attempt_id) ON DELETE CASCADE,
  step_id TEXT NOT NULL REFERENCES steps(step_id) ON DELETE CASCADE,
  message_id TEXT NOT NULL UNIQUE REFERENCES messages(message_id) ON DELETE RESTRICT,
  turn_group_id TEXT NOT NULL UNIQUE REFERENCES context_turn_groups(turn_group_id) ON DELETE RESTRICT,
  context_item_id TEXT NOT NULL UNIQUE REFERENCES context_items(context_item_id) ON DELETE RESTRICT,
  termination_kind TEXT NOT NULL CHECK (termination_kind IN ('failed', 'cancelled', 'interrupted')),
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE projection_decisions (
  anchor_context_item_id TEXT NOT NULL REFERENCES context_items(context_item_id) ON DELETE CASCADE,
  stage TEXT NOT NULL CHECK (stage IN ('tool_result_budget', 'snip', 'microcompact', 'context_collapse')),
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
  loaded_by TEXT NOT NULL CHECK (loaded_by IN ('eager', 'capability_search', 'user', 'parent_copy')),
  loaded_at TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision BETWEEN 0 AND 9007199254740991),
  PRIMARY KEY (agent_id, capability_id),
  FOREIGN KEY (agent_id, capability_id, definition_digest)
    REFERENCES agent_assigned_capabilities(agent_id, capability_id, definition_digest) ON DELETE CASCADE
) STRICT;

CREATE TABLE schema_migrations (
  owner_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  name TEXT NOT NULL,
  applied_at TEXT NOT NULL,
  PRIMARY KEY (owner_id, version)
) STRICT;

CREATE INDEX idx_agents_task_parent ON agents(task_id, parent_agent_id, created_seq);
CREATE INDEX idx_tasks_archive ON tasks(archived_at, updated_at, task_id);
CREATE INDEX idx_pending_session_seq ON pending_messages(session_id, pending_seq);
CREATE INDEX idx_context_session_ordinal ON context_items(session_id, ordinal DESC);
CREATE UNIQUE INDEX idx_messages_client_request ON messages(client_id, client_request_id)
  WHERE client_id IS NOT NULL AND client_request_id IS NOT NULL;
CREATE INDEX idx_context_group ON context_items(turn_group_id, turn_group_ordinal);
CREATE INDEX idx_steps_run_status ON steps(run_id, status);
CREATE INDEX idx_attempts_step_order ON model_attempts(step_id, attempt_ordinal);
CREATE INDEX idx_attempts_operation_order ON model_attempts(attempt_kind, operation_id, attempt_ordinal);
CREATE INDEX idx_partitions_step_order ON call_partitions(attempt_id, partition_ordinal);
CREATE INDEX idx_calls_partition_state ON calls(partition_id, state, call_ordinal);
CREATE UNIQUE INDEX idx_calls_attempt_ordinal ON calls(attempt_id, call_ordinal) WHERE attempt_id IS NOT NULL;
CREATE UNIQUE INDEX idx_calls_provider_id ON calls(attempt_id, provider_call_id) WHERE provider_call_id IS NOT NULL;
CREATE UNIQUE INDEX idx_calls_direct_request ON calls(client_id, client_request_id)
  WHERE client_id IS NOT NULL AND client_request_id IS NOT NULL;
CREATE INDEX idx_calls_session ON calls(session_id, created_at, call_id)
  WHERE session_id IS NOT NULL;
CREATE UNIQUE INDEX idx_one_live_run_per_session ON runs(session_id)
  WHERE status IN ('READY', 'RUNNING', 'WAITING');
CREATE UNIQUE INDEX idx_one_live_attempt_per_step ON model_attempts(step_id)
  WHERE attempt_kind = 'agent' AND status IN ('PREPARED', 'STREAMING');
CREATE UNIQUE INDEX idx_one_live_attempt_per_operation ON model_attempts(attempt_kind, operation_id)
  WHERE operation_id IS NOT NULL AND status IN ('PREPARED', 'STREAMING');

INSERT INTO instance_state(singleton_id, state_revision, updated_at)
VALUES (1, 0, '1970-01-01T00:00:00.000Z');

INSERT INTO schema_migrations(owner_id, version, name, applied_at)
VALUES ('core', 1, 'initial', '1970-01-01T00:00:00.000Z');
