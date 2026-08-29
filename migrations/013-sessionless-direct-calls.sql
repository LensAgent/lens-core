PRAGMA foreign_keys = OFF;
PRAGMA legacy_alter_table = ON;

DROP TRIGGER trg_direct_calls_workspace_insert;
DROP TRIGGER trg_direct_calls_workspace_update;
DROP TRIGGER calls_sync_legacy_insert;
DROP TRIGGER calls_sync_legacy_update;

ALTER TABLE calls RENAME TO calls_v12;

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
  user_prompt_json TEXT,
  adapter_state_json TEXT,
  parent_call_id TEXT REFERENCES calls(call_id) ON DELETE SET NULL,
  lifecycle_state TEXT NOT NULL DEFAULT 'TERMINAL'
    CHECK (lifecycle_state IN ('WAITING', 'QUEUED', 'RUNNING', 'TERMINAL')),
  wait_reason TEXT CHECK (wait_reason IS NULL OR wait_reason IN ('user_input', 'policy_review')),
  workspace_id TEXT REFERENCES workspaces(workspace_id) ON DELETE RESTRICT,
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

INSERT INTO calls(
  call_id, session_id, step_id, attempt_id, partition_id, call_ordinal,
  provider_call_id, source, requested_capability, capability_id,
  capability_definition_digest, arguments_json, policy_value, effect_scope,
  concurrency_json, state, auto_review_passed, outcome, outcome_unknown,
  error_code, client_id, client_request_id, client_request_digest, created_at,
  started_at, completed_at, yielded_at, revision, user_prompt_json,
  adapter_state_json, parent_call_id, lifecycle_state, wait_reason, workspace_id
)
SELECT
  call_id, session_id, step_id, attempt_id, partition_id, call_ordinal,
  provider_call_id, source, requested_capability, capability_id,
  capability_definition_digest, arguments_json, policy_value, effect_scope,
  concurrency_json, state, auto_review_passed, outcome, outcome_unknown,
  error_code, client_id, client_request_id, client_request_digest, created_at,
  started_at, completed_at, yielded_at, revision, user_prompt_json,
  adapter_state_json, parent_call_id, lifecycle_state, wait_reason, workspace_id
FROM calls_v12;

DROP TABLE calls_v12;

CREATE UNIQUE INDEX idx_calls_attempt_ordinal
  ON calls(attempt_id, call_ordinal) WHERE attempt_id IS NOT NULL;
CREATE UNIQUE INDEX idx_calls_provider_id
  ON calls(attempt_id, provider_call_id) WHERE provider_call_id IS NOT NULL;
CREATE UNIQUE INDEX idx_calls_direct_request
  ON calls(client_id, client_request_id)
  WHERE client_id IS NOT NULL AND client_request_id IS NOT NULL;
CREATE INDEX idx_calls_partition_state ON calls(partition_id, state, call_ordinal);
CREATE INDEX idx_calls_session ON calls(session_id, created_at, call_id)
  WHERE session_id IS NOT NULL;
CREATE INDEX calls_parent_call_id_idx ON calls(parent_call_id);
CREATE INDEX idx_calls_lifecycle_state ON calls(lifecycle_state, call_ordinal);
CREATE INDEX idx_calls_workspace_lifecycle
  ON calls(workspace_id, lifecycle_state, created_at, call_id)
  WHERE workspace_id IS NOT NULL;

CREATE TRIGGER calls_sync_legacy_insert
AFTER INSERT ON calls
BEGIN
  UPDATE calls SET state = CASE NEW.lifecycle_state
    WHEN 'WAITING' THEN CASE NEW.wait_reason WHEN 'policy_review' THEN 'WAITING_REVIEW' ELSE 'WAITING_USER' END
    WHEN 'QUEUED' THEN 'QUEUED'
    WHEN 'RUNNING' THEN 'EXECUTING'
    ELSE CASE WHEN NEW.yielded_at IS NULL THEN 'COMPLETED' ELSE 'YIELDED' END
  END WHERE call_id = NEW.call_id;
END;

CREATE TRIGGER calls_sync_legacy_update
AFTER UPDATE OF lifecycle_state, wait_reason, yielded_at ON calls
BEGIN
  UPDATE calls SET state = CASE NEW.lifecycle_state
    WHEN 'WAITING' THEN CASE NEW.wait_reason WHEN 'policy_review' THEN 'WAITING_REVIEW' ELSE 'WAITING_USER' END
    WHEN 'QUEUED' THEN 'QUEUED'
    WHEN 'RUNNING' THEN 'EXECUTING'
    ELSE CASE WHEN NEW.yielded_at IS NULL THEN 'COMPLETED' ELSE 'YIELDED' END
  END WHERE call_id = NEW.call_id;
END;

CREATE TRIGGER trg_direct_calls_workspace_insert
BEFORE INSERT ON calls
WHEN (NEW.source = 'user' AND (
    NEW.workspace_id IS NULL
    OR NOT EXISTS (SELECT 1 FROM workspaces WHERE workspace_id = NEW.workspace_id)
    OR (NEW.session_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM sessions
      WHERE sessions.session_id = NEW.session_id
        AND sessions.project_id = (
          SELECT project_id FROM workspaces WHERE workspace_id = NEW.workspace_id
        )
    ))
  ))
  OR (NEW.source = 'llm' AND (NEW.workspace_id IS NOT NULL OR NEW.session_id IS NOT NULL))
BEGIN
  SELECT RAISE(ABORT, 'Direct Call Workspace ownership is invalid');
END;

CREATE TRIGGER trg_direct_calls_workspace_update
BEFORE UPDATE OF source, workspace_id, session_id ON calls
WHEN (NEW.source = 'user' AND (
    NEW.workspace_id IS NULL
    OR NOT EXISTS (SELECT 1 FROM workspaces WHERE workspace_id = NEW.workspace_id)
    OR (NEW.session_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM sessions
      WHERE sessions.session_id = NEW.session_id
        AND sessions.project_id = (
          SELECT project_id FROM workspaces WHERE workspace_id = NEW.workspace_id
        )
    ))
  ))
  OR (NEW.source = 'llm' AND (NEW.workspace_id IS NOT NULL OR NEW.session_id IS NOT NULL))
BEGIN
  SELECT RAISE(ABORT, 'Direct Call Workspace ownership is invalid');
END;

INSERT INTO schema_migrations(owner_id, version, name, applied_at)
VALUES ('core', 13, 'sessionless-direct-calls', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));

PRAGMA legacy_alter_table = OFF;
PRAGMA foreign_keys = ON;
