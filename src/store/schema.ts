/** Version 14 retains explicitly selected community model metadata. */
export const DATABASE_FORMAT_VERSION = 19

export const PAYLOAD_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  messages: ['content', 'metadata_json'],
  pending_messages: ['content'],
  runs: ['goal_message_ids_json', 'error_message', 'authorization_json'],
  steps: ['error_message'],
  model_attempts: ['request_json', 'preparation_json', 'observation_json', 'usage_json'],
  attempt_capabilities: ['schema_json'],
  calls: ['input_json', 'continuation_json', 'auto_review_json', 'authorization_json'],
  results: ['content_json', 'error_message', 'terminal_archive_json'],
  context_items: ['content', 'metadata_json'],
  context_overrides: ['instructions'],
  working_context_items: ['content'],
  working_contexts: ['prefixes_json', 'messages_json', 'request_frame_json'],
  context_compactions: ['covered_item_ids_json', 'focus'],
  projection_decisions: ['details_json'],
  agent_todos: ['items_json'],
  agent_idle_compactions: ['authorization_json'],
  ingress_requests: ['response_json'],
  side_effect_ledgers: ['content'],
  purge_cleanups: ['payload_json']
}

export const STATE_TABLES = [
  'instance', 'provider_model_catalogs', 'community_model_catalogs', 'projects', 'project_disabled_skills', 'workspaces', 'workspace_paths', 'tasks', 'sessions', 'agents', 'agent_idle_compactions', 'messages',
  'pending_messages', 'runs', 'side_questions', 'steps', 'model_attempts', 'attempt_capabilities', 'attempt_tool_ordinals',
  'call_partitions', 'calls', 'results', 'git_worktrees', 'artifacts', 'result_artifacts', 'context_turn_groups',
  'context_items', 'context_overrides', 'working_contexts', 'working_context_items', 'context_compactions',
  'projection_decisions', 'capability_assignments', 'capability_loads', 'agent_todos', 'todo_reminder_state',
  'ingress_requests', 'side_effect_ledgers', 'purge_cleanups'
] as const

export const schema = `
PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS instance (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  epoch TEXT NOT NULL,
  state_revision INTEGER NOT NULL CHECK (state_revision >= 0),
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS provider_model_catalogs (
  provider_id TEXT PRIMARY KEY,
  config_digest TEXT NOT NULL,
  adapter TEXT NOT NULL,
  content_digest TEXT NOT NULL,
  model_ids_json TEXT NOT NULL CHECK (json_valid(model_ids_json)),
  revision INTEGER NOT NULL CHECK (revision >= 0),
  fetched_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS community_model_catalogs (
  provider_id TEXT PRIMARY KEY,
  source_provider_id TEXT NOT NULL,
  config_digest TEXT NOT NULL,
  content_digest TEXT NOT NULL,
  models_json TEXT NOT NULL CHECK (json_valid(models_json)),
  revision INTEGER NOT NULL CHECK (revision >= 0),
  fetched_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  max_subagent_depth INTEGER NOT NULL DEFAULT 4 CHECK (max_subagent_depth >= 0),
  archived_at TEXT,
  revision INTEGER NOT NULL CHECK (revision >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS project_disabled_skills (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  capability_id TEXT NOT NULL,
  PRIMARY KEY(project_id, capability_id)
) STRICT;

CREATE TABLE IF NOT EXISTS workspaces (
  executor_ref TEXT,
  executor_id TEXT NOT NULL DEFAULT 'remote' CHECK (executor_id IN ('local', 'remote')),
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  is_default INTEGER NOT NULL CHECK (is_default IN (0, 1)),
  revision INTEGER NOT NULL CHECK (revision >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(project_id, name)
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS workspace_default ON workspaces(project_id) WHERE is_default = 1;

CREATE TABLE IF NOT EXISTS workspace_paths (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  path TEXT NOT NULL,
  PRIMARY KEY(workspace_id, ordinal),
  UNIQUE(workspace_id, path)
) STRICT;

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  archived_at TEXT,
  revision INTEGER NOT NULL CHECK (revision >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  archived_at TEXT,
  revision INTEGER NOT NULL CHECK (revision >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  parent_agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('IDLE', 'RUNNING', 'WAITING', 'STOPPED')),
  model TEXT NOT NULL,
  model_reasoning_effort TEXT NOT NULL,
  policy_preset TEXT NOT NULL,
  context_revision INTEGER NOT NULL CHECK (context_revision >= 0),
  revision INTEGER NOT NULL CHECK (revision >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS agent_idle_compactions (
  agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  authorization_json ANY CHECK (authorization_json IS NULL OR typeof(authorization_json) IN ('text', 'blob')),
  state TEXT NOT NULL CHECK (state IN ('disabled', 'waiting', 'running', 'succeeded', 'failed', 'superseded', 'interrupted')),
  revision INTEGER NOT NULL CHECK (revision >= 0),
  last_context_revision INTEGER CHECK (last_context_revision IS NULL OR last_context_revision >= 0),
  last_started_at TEXT,
  last_finished_at TEXT,
  last_error_code TEXT,
  last_attempt_id TEXT REFERENCES model_attempts(id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL,
  CHECK (enabled = 0 OR authorization_json IS NOT NULL)
) STRICT;

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  source_agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
  role TEXT NOT NULL CHECK (role IN ('system', 'user', 'assistant', 'tool')),
  content ANY NOT NULL CHECK (content IS NULL OR typeof(content) IN ('text', 'blob')),
  metadata_json ANY CHECK (metadata_json IS NULL OR typeof(metadata_json) IN ('text', 'blob')),
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS pending_messages (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  source_agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
  content ANY NOT NULL CHECK (content IS NULL OR typeof(content) IN ('text', 'blob')),
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  revision INTEGER NOT NULL CHECK (revision >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(agent_id, ordinal)
) STRICT;

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  authorization_json ANY CHECK (authorization_json IS NULL OR typeof(authorization_json) IN ('text', 'blob')),
  goal_message_ids_json ANY NOT NULL CHECK (goal_message_ids_json IS NULL OR typeof(goal_message_ids_json) IN ('text', 'blob')),
  initial_step_pending INTEGER NOT NULL DEFAULT 0 CHECK (initial_step_pending IN (0, 1)),
  state TEXT NOT NULL CHECK (state IN ('READY', 'RUNNING', 'WAITING', 'TERMINAL')),
  outcome TEXT CHECK (outcome IN ('success', 'failed', 'cancelled', 'interrupted')),
  error_code TEXT,
  error_message ANY CHECK (error_message IS NULL OR typeof(error_message) IN ('text', 'blob')),
  revision INTEGER NOT NULL CHECK (revision >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS side_questions (
  agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
  source_agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
  source_context_revision INTEGER NOT NULL CHECK (source_context_revision >= 0),
  source_turn_group_id TEXT,
  run_id TEXT NOT NULL UNIQUE REFERENCES runs(id) ON DELETE CASCADE,
  question_message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS side_questions_by_source ON side_questions(source_agent_id, created_at);

CREATE TABLE IF NOT EXISTS steps (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  turn_group_id TEXT NOT NULL REFERENCES context_turn_groups(id) ON DELETE RESTRICT,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  state TEXT NOT NULL CHECK (state IN ('RUNNING', 'WAITING', 'TERMINAL')),
  outcome TEXT CHECK (outcome IN ('success', 'failed', 'cancelled', 'interrupted')),
  error_code TEXT,
  error_message ANY CHECK (error_message IS NULL OR typeof(error_message) IN ('text', 'blob')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(run_id, ordinal)
) STRICT;

CREATE TABLE IF NOT EXISTS model_attempts (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  step_id TEXT REFERENCES steps(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('agent', 'compaction')),
  sequence INTEGER NOT NULL CHECK (sequence >= 0),
  model TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('PREPARED', 'RUNNING', 'TERMINAL')),
  outcome TEXT CHECK (outcome IN ('success', 'failed', 'cancelled', 'interrupted')),
  profile_id TEXT NOT NULL,
  profile_version INTEGER NOT NULL CHECK (profile_version >= 1),
  profile_digest TEXT NOT NULL,
  config_digest TEXT NOT NULL,
  context_revision INTEGER NOT NULL CHECK (context_revision >= 0),
  request_digest TEXT NOT NULL,
  request_json ANY CHECK (request_json IS NULL OR typeof(request_json) IN ('text', 'blob')),
  request_snapshot_state TEXT NOT NULL DEFAULT 'present' CHECK (request_snapshot_state IN ('present', 'pruned')),
  request_snapshot_pruned_at TEXT,
  observation_json ANY CHECK (observation_json IS NULL OR typeof(observation_json) IN ('text', 'blob')),
  preparation_json ANY NOT NULL CHECK (preparation_json IS NULL OR typeof(preparation_json) IN ('text', 'blob')),
  usage_json ANY CHECK (usage_json IS NULL OR typeof(usage_json) IN ('text', 'blob')),
  error_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(agent_id, kind, sequence)
) STRICT;

CREATE TABLE IF NOT EXISTS attempt_capabilities (
  attempt_id TEXT NOT NULL REFERENCES model_attempts(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  capability_id TEXT NOT NULL,
  schema_json ANY NOT NULL CHECK (schema_json IS NULL OR typeof(schema_json) IN ('text', 'blob')),
  PRIMARY KEY(attempt_id, ordinal),
  UNIQUE(attempt_id, capability_id)
) STRICT;

CREATE TABLE IF NOT EXISTS attempt_tool_ordinals (
  attempt_id TEXT NOT NULL REFERENCES model_attempts(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  provider_tool_id TEXT,
  complete INTEGER NOT NULL CHECK (complete IN (0, 1)),
  PRIMARY KEY(attempt_id, ordinal)
) STRICT;

CREATE TABLE IF NOT EXISTS call_partitions (
  id TEXT PRIMARY KEY,
  step_id TEXT NOT NULL REFERENCES steps(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  mode TEXT NOT NULL CHECK (mode IN ('parallel', 'serial')),
  created_at TEXT NOT NULL,
  UNIQUE(step_id, ordinal)
) STRICT;

CREATE TABLE IF NOT EXISTS calls (
  id TEXT PRIMARY KEY,
  terminal_id TEXT UNIQUE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  authorization_json ANY CHECK (authorization_json IS NULL OR typeof(authorization_json) IN ('text', 'blob')),
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE RESTRICT,
  agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
  step_id TEXT REFERENCES steps(id) ON DELETE CASCADE,
  attempt_id TEXT REFERENCES model_attempts(id) ON DELETE CASCADE,
  partition_id TEXT REFERENCES call_partitions(id) ON DELETE CASCADE,
  parent_call_id TEXT REFERENCES calls(id) ON DELETE CASCADE,
  source TEXT NOT NULL CHECK (source IN ('user', 'llm', 'program')),
  capability_id TEXT NOT NULL,
  provider_call_id TEXT,
  call_ordinal INTEGER CHECK (call_ordinal >= 0),
  input_json ANY NOT NULL CHECK (input_json IS NULL OR typeof(input_json) IN ('text', 'blob')),
  continuation_json ANY CHECK (continuation_json IS NULL OR typeof(continuation_json) IN ('text', 'blob')),
  effect TEXT NOT NULL CHECK (effect IN ('read_only', 'workspace_write', 'external', 'full')),
  policy TEXT CHECK (policy IN ('read_only', 'workspace_write', 'external', 'ask', 'auto_approve', 'full_access')),
  state TEXT NOT NULL CHECK (state IN ('WAITING', 'QUEUED', 'RUNNING', 'TERMINAL')),
  wait_reason TEXT CHECK (wait_reason IN ('user_input', 'policy_review')),
  outcome TEXT CHECK (outcome IN ('success', 'failed', 'cancelled', 'interrupted')),
  outcome_unknown INTEGER NOT NULL CHECK (outcome_unknown IN (0, 1)),
  delivery TEXT NOT NULL DEFAULT 'foreground' CHECK (delivery IN ('foreground','background','notified')),
  auto_review_passed INTEGER CHECK (auto_review_passed IN (0, 1)),
  auto_review_json ANY CHECK (auto_review_json IS NULL OR typeof(auto_review_json) IN ('text', 'blob')),
  revision INTEGER NOT NULL CHECK (revision >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(attempt_id, call_ordinal)
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS calls_by_provider_call ON calls(attempt_id, provider_call_id) WHERE provider_call_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS results (
  terminal_archive_json ANY CHECK (terminal_archive_json IS NULL OR typeof(terminal_archive_json) IN ('text', 'blob')),
  archive_pending INTEGER NOT NULL DEFAULT 0 CHECK (archive_pending IN (0,1)),
  capture TEXT NOT NULL DEFAULT 'unknown' CHECK (capture IN ('complete', 'partial', 'unknown')),
  stored TEXT NOT NULL DEFAULT 'unknown' CHECK (stored IN ('full', 'unknown')),
  id TEXT PRIMARY KEY,
  call_id TEXT NOT NULL UNIQUE REFERENCES calls(id) ON DELETE CASCADE,
  outcome TEXT NOT NULL CHECK (outcome IN ('success', 'failed', 'cancelled', 'interrupted')),
  content_json ANY NOT NULL CHECK (content_json IS NULL OR typeof(content_json) IN ('text', 'blob')),
  truncated INTEGER NOT NULL DEFAULT 0 CHECK (truncated IN (0, 1)),
  error_code TEXT,
  error_message ANY CHECK (error_message IS NULL OR typeof(error_message) IN ('text', 'blob')),
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS git_worktrees (
  call_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  source_workspace_id TEXT NOT NULL,
  target_workspace_id TEXT NOT NULL,
  executor_id TEXT NOT NULL,
  source_root TEXT NOT NULL,
  target_root TEXT NOT NULL,
  path TEXT NOT NULL,
  branch TEXT NOT NULL,
  base_commit TEXT NOT NULL,
  derived_project_id TEXT UNIQUE REFERENCES projects(id) ON DELETE RESTRICT,
  state TEXT NOT NULL CHECK (state IN ('created', 'removed')),
  revision INTEGER NOT NULL CHECK (revision >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS git_worktrees_by_project ON git_worktrees(project_id, created_at);

CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  media_type TEXT NOT NULL,
  relative_path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
  created_at TEXT NOT NULL
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS artifact_identity ON artifacts(project_id, sha256, name, media_type);
CREATE INDEX IF NOT EXISTS artifacts_by_path ON artifacts(relative_path);

CREATE TABLE IF NOT EXISTS result_artifacts (
  result_id TEXT NOT NULL REFERENCES results(id) ON DELETE CASCADE,
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE RESTRICT,
  PRIMARY KEY(result_id, artifact_id)
) STRICT;

-- Executor owns edit_file/patch_file history. Core identifies these changes by Call and Workspace.

CREATE TABLE IF NOT EXISTS context_turn_groups (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  kind TEXT NOT NULL CHECK (kind IN ('turn', 'compaction', 'included', 'ledger')),
  state TEXT NOT NULL CHECK (state IN ('OPEN', 'COMPLETE', 'ABORTED')),
  revision INTEGER NOT NULL CHECK (revision >= 0),
  created_at TEXT NOT NULL,
  completed_at TEXT,
  UNIQUE(agent_id, ordinal)
) STRICT;

CREATE TABLE IF NOT EXISTS context_items (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  turn_group_id TEXT NOT NULL REFERENCES context_turn_groups(id) ON DELETE CASCADE,
  turn_group_ordinal INTEGER NOT NULL CHECK (turn_group_ordinal >= 0),
  kind TEXT NOT NULL CHECK (kind IN ('message', 'tool_calls', 'result', 'compaction')),
  source_id TEXT NOT NULL,
  role TEXT CHECK (role IN ('system', 'user', 'assistant', 'tool')),
  content ANY NOT NULL CHECK (content IS NULL OR typeof(content) IN ('text', 'blob')),
  metadata_json ANY CHECK (metadata_json IS NULL OR typeof(metadata_json) IN ('text', 'blob')),
  tool_call_id TEXT,
  tool_name TEXT,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  visible INTEGER NOT NULL CHECK (visible IN (0, 1)),
  locked INTEGER NOT NULL CHECK (locked IN (0, 1)),
  revision INTEGER NOT NULL CHECK (revision >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(agent_id, ordinal),
  UNIQUE(turn_group_id, turn_group_ordinal)
) STRICT;

CREATE TABLE IF NOT EXISTS context_overrides (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  target_kind TEXT NOT NULL CHECK (target_kind IN ('agent', 'message', 'result', 'artifact')),
  target_id TEXT NOT NULL,
  instructions ANY NOT NULL CHECK (instructions IS NULL OR typeof(instructions) IN ('text', 'blob')),
  revision INTEGER NOT NULL CHECK (revision >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(agent_id, target_kind, target_id)
) STRICT;

CREATE TABLE IF NOT EXISTS todo_reminder_state (
  agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
  last_context_rowid INTEGER NOT NULL DEFAULT 0,
  pending_tokens INTEGER NOT NULL DEFAULT 0 CHECK (pending_tokens >= 0)
) STRICT;

CREATE TABLE IF NOT EXISTS working_context_items (
  context_item_id TEXT PRIMARY KEY REFERENCES context_items(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  source_revision INTEGER NOT NULL,
  content ANY NOT NULL CHECK (content IS NULL OR typeof(content) IN ('text', 'blob')),
  snipped INTEGER NOT NULL DEFAULT 0 CHECK (snipped IN (0, 1))
) STRICT;
CREATE INDEX IF NOT EXISTS working_context_agent ON working_context_items(agent_id);

CREATE TABLE IF NOT EXISTS working_contexts (
  agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
  source_revision INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  digest TEXT NOT NULL,
  prefixes_json ANY NOT NULL CHECK (prefixes_json IS NULL OR typeof(prefixes_json) IN ('text', 'blob')),
  messages_json ANY CHECK (messages_json IS NULL OR typeof(messages_json) IN ('text', 'blob')),
  request_frame_json ANY CHECK (request_frame_json IS NULL OR typeof(request_frame_json) IN ('text', 'blob')),
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS context_compactions (
  context_item_id TEXT PRIMARY KEY REFERENCES context_items(id) ON DELETE CASCADE,
  source_revision INTEGER NOT NULL,
  covered_item_ids_json ANY NOT NULL CHECK (covered_item_ids_json IS NULL OR typeof(covered_item_ids_json) IN ('text', 'blob')),
  focus ANY CHECK (focus IS NULL OR typeof(focus) IN ('text', 'blob'))
) STRICT;

CREATE TABLE IF NOT EXISTS projection_decisions (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  attempt_id TEXT REFERENCES model_attempts(id) ON DELETE CASCADE,
  stage TEXT NOT NULL,
  source_tokens INTEGER NOT NULL CHECK (source_tokens >= 0),
  projected_tokens INTEGER NOT NULL CHECK (projected_tokens >= 0),
  details_json ANY NOT NULL CHECK (details_json IS NULL OR typeof(details_json) IN ('text', 'blob')),
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS capability_assignments (
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  capability_id TEXT NOT NULL,
  policy TEXT NOT NULL CHECK (policy IN ('read_only', 'workspace_write', 'external', 'ask', 'auto_approve', 'full_access')),
  assigned_at TEXT NOT NULL,
  PRIMARY KEY(agent_id, capability_id)
) STRICT;

CREATE TABLE IF NOT EXISTS capability_loads (
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  capability_id TEXT NOT NULL,
  loaded_at TEXT NOT NULL,
  PRIMARY KEY(agent_id, capability_id),
  FOREIGN KEY(agent_id, capability_id) REFERENCES capability_assignments(agent_id, capability_id) ON DELETE CASCADE
) STRICT;

CREATE TABLE IF NOT EXISTS agent_todos (
  agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
  items_json ANY NOT NULL CHECK (items_json IS NULL OR typeof(items_json) IN ('text', 'blob')),
  revision INTEGER NOT NULL CHECK (revision >= 0),
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS ingress_requests (
  scope_key TEXT NOT NULL,
  client_id TEXT NOT NULL,
  key TEXT NOT NULL,
  operation TEXT NOT NULL,
  request_digest TEXT NOT NULL,
  response_json ANY NOT NULL CHECK (response_json IS NULL OR typeof(response_json) IN ('text', 'blob')),
  response_pruned_at TEXT,
  result_reference_json TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY(client_id, key)
) STRICT;

CREATE TABLE IF NOT EXISTS side_effect_ledgers (
  id TEXT PRIMARY KEY,
  step_id TEXT NOT NULL REFERENCES steps(id) ON DELETE CASCADE,
  content ANY NOT NULL CHECK (content IS NULL OR typeof(content) IN ('text', 'blob')),
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS purge_cleanups (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  executor_state_id TEXT NOT NULL,
  payload_json ANY NOT NULL CHECK (payload_json IS NULL OR typeof(payload_json) IN ('text', 'blob')),
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS storage_cold_scopes (
  scope TEXT PRIMARY KEY
) STRICT;

CREATE INDEX IF NOT EXISTS tasks_by_project ON tasks(project_id, archived_at, updated_at DESC);
CREATE INDEX IF NOT EXISTS sessions_by_task ON sessions(task_id, archived_at, updated_at DESC);
CREATE INDEX IF NOT EXISTS agents_by_session ON agents(session_id, parent_agent_id, created_at);
CREATE INDEX IF NOT EXISTS agents_by_task ON agents(task_id, created_at);
CREATE INDEX IF NOT EXISTS agents_by_parent ON agents(parent_agent_id, created_at, id) WHERE parent_agent_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS pending_by_message ON pending_messages(message_id);
CREATE INDEX IF NOT EXISTS runs_by_agent ON runs(agent_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS one_live_run_per_agent ON runs(agent_id) WHERE state != 'TERMINAL';
CREATE INDEX IF NOT EXISTS steps_by_turn_group ON steps(turn_group_id);
CREATE INDEX IF NOT EXISTS attempts_by_step ON model_attempts(step_id, sequence);
CREATE INDEX IF NOT EXISTS calls_by_project ON calls(project_id, state, created_at DESC);
CREATE INDEX IF NOT EXISTS calls_by_step ON calls(step_id, call_ordinal, id);
CREATE INDEX IF NOT EXISTS calls_by_partition ON calls(partition_id) WHERE partition_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS calls_by_parent ON calls(parent_call_id) WHERE parent_call_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS results_archive_pending ON results(call_id) WHERE archive_pending = 1;
CREATE INDEX IF NOT EXISTS result_artifacts_by_artifact ON result_artifacts(artifact_id);
CREATE INDEX IF NOT EXISTS context_by_source ON context_items(source_id, kind, agent_id);
CREATE INDEX IF NOT EXISTS context_overrides_by_target ON context_overrides(target_kind, target_id);
CREATE INDEX IF NOT EXISTS projection_decisions_by_agent_stage ON projection_decisions(agent_id, stage, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS projection_decisions_by_attempt ON projection_decisions(attempt_id);
CREATE INDEX IF NOT EXISTS messages_by_agent_time ON messages(agent_id, created_at);
CREATE INDEX IF NOT EXISTS messages_by_source_agent ON messages(agent_id, source_agent_id) WHERE source_agent_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS calls_by_agent_time ON calls(agent_id, updated_at);
CREATE INDEX IF NOT EXISTS ingress_response_retention ON ingress_requests(response_pruned_at, created_at);
CREATE INDEX IF NOT EXISTS attempts_by_model ON model_attempts(agent_id, kind, model);
CREATE INDEX IF NOT EXISTS attempt_request_retention ON model_attempts(request_snapshot_state, state, updated_at);
CREATE INDEX IF NOT EXISTS calls_by_attempt_state ON calls(attempt_id, state);
CREATE INDEX IF NOT EXISTS attempts_by_agent_time ON model_attempts(agent_id, updated_at);
CREATE INDEX IF NOT EXISTS steps_by_run_time ON steps(run_id, updated_at);

CREATE INDEX IF NOT EXISTS artifacts_by_project ON artifacts(project_id, created_at DESC);
`
