PRAGMA foreign_keys = ON;

-- Keep the pre-v1 status columns as a compatibility shadow while the canonical
-- lifecycle contract moves to state/outcome. Existing Store transactions are
-- synchronized by the triggers below, so old databases do not need destructive
-- table rebuilds.
ALTER TABLE runs ADD COLUMN state TEXT NOT NULL DEFAULT 'TERMINAL'
  CHECK (state IN ('READY', 'RUNNING', 'WAITING', 'TERMINAL'));
ALTER TABLE runs ADD COLUMN outcome TEXT
  CHECK (outcome IS NULL OR outcome IN ('success', 'failed', 'cancelled', 'interrupted'));

ALTER TABLE steps ADD COLUMN state TEXT NOT NULL DEFAULT 'TERMINAL'
  CHECK (state IN ('RUNNING', 'WAITING', 'TERMINAL'));
ALTER TABLE steps ADD COLUMN outcome TEXT
  CHECK (outcome IS NULL OR outcome IN ('success', 'failed', 'cancelled', 'interrupted'));

ALTER TABLE model_attempts ADD COLUMN state TEXT NOT NULL DEFAULT 'TERMINAL'
  CHECK (state IN ('PREPARED', 'RUNNING', 'TERMINAL'));
ALTER TABLE model_attempts ADD COLUMN outcome TEXT
  CHECK (outcome IS NULL OR outcome IN ('success', 'failed', 'cancelled', 'interrupted'));

ALTER TABLE calls ADD COLUMN lifecycle_state TEXT NOT NULL DEFAULT 'TERMINAL'
  CHECK (lifecycle_state IN ('WAITING', 'QUEUED', 'RUNNING', 'TERMINAL'));
ALTER TABLE calls ADD COLUMN wait_reason TEXT
  CHECK (wait_reason IS NULL OR wait_reason IN ('user_input', 'policy_review'));

UPDATE runs
SET state = CASE status
  WHEN 'READY' THEN 'READY'
  WHEN 'RUNNING' THEN 'RUNNING'
  WHEN 'WAITING' THEN 'WAITING'
  ELSE 'TERMINAL'
END,
outcome = CASE status
  WHEN 'COMPLETED' THEN 'success'
  WHEN 'FAILED' THEN 'failed'
  WHEN 'CANCELLED' THEN 'cancelled'
  WHEN 'INTERRUPTED' THEN 'interrupted'
  ELSE NULL
END;

UPDATE steps
SET state = CASE status
  WHEN 'MODEL_STREAMING' THEN 'RUNNING'
  WHEN 'WAITING_CALLS' THEN 'WAITING'
  ELSE 'TERMINAL'
END,
outcome = CASE status
  WHEN 'COMPLETED' THEN 'success'
  WHEN 'FAILED' THEN 'failed'
  WHEN 'CANCELLED' THEN 'cancelled'
  WHEN 'INTERRUPTED' THEN 'interrupted'
  ELSE NULL
END;

UPDATE model_attempts
SET state = CASE status
  WHEN 'PREPARED' THEN 'PREPARED'
  WHEN 'STREAMING' THEN 'RUNNING'
  ELSE 'TERMINAL'
END,
outcome = CASE status
  WHEN 'COMPLETED' THEN 'success'
  WHEN 'FAILED' THEN 'failed'
  WHEN 'CANCELLED' THEN 'cancelled'
  WHEN 'INTERRUPTED' THEN 'interrupted'
  ELSE NULL
END;

UPDATE calls
SET lifecycle_state = CASE state
  WHEN 'WAITING_REVIEW' THEN 'WAITING'
  WHEN 'WAITING_USER' THEN 'WAITING'
  WHEN 'QUEUED' THEN 'QUEUED'
  WHEN 'EXECUTING' THEN 'RUNNING'
  ELSE 'TERMINAL'
END,
wait_reason = CASE state
  WHEN 'WAITING_REVIEW' THEN 'policy_review'
  WHEN 'WAITING_USER' THEN 'user_input'
  ELSE NULL
END;

CREATE TRIGGER runs_sync_lifecycle_insert
AFTER INSERT ON runs
BEGIN
  UPDATE runs SET
    state = CASE NEW.status
      WHEN 'READY' THEN 'READY'
      WHEN 'RUNNING' THEN 'RUNNING'
      WHEN 'WAITING' THEN 'WAITING'
      ELSE 'TERMINAL'
    END,
    outcome = CASE NEW.status
      WHEN 'COMPLETED' THEN 'success'
      WHEN 'FAILED' THEN 'failed'
      WHEN 'CANCELLED' THEN 'cancelled'
      WHEN 'INTERRUPTED' THEN 'interrupted'
      ELSE NULL
    END
  WHERE run_id = NEW.run_id;
END;

CREATE TRIGGER runs_sync_lifecycle_update
AFTER UPDATE OF status ON runs
BEGIN
  UPDATE runs SET
    state = CASE NEW.status
      WHEN 'READY' THEN 'READY'
      WHEN 'RUNNING' THEN 'RUNNING'
      WHEN 'WAITING' THEN 'WAITING'
      ELSE 'TERMINAL'
    END,
    outcome = CASE NEW.status
      WHEN 'COMPLETED' THEN 'success'
      WHEN 'FAILED' THEN 'failed'
      WHEN 'CANCELLED' THEN 'cancelled'
      WHEN 'INTERRUPTED' THEN 'interrupted'
      ELSE NULL
    END
  WHERE run_id = NEW.run_id;
END;

CREATE TRIGGER steps_sync_lifecycle_insert
AFTER INSERT ON steps
BEGIN
  UPDATE steps SET
    state = CASE NEW.status
      WHEN 'MODEL_STREAMING' THEN 'RUNNING'
      WHEN 'WAITING_CALLS' THEN 'WAITING'
      ELSE 'TERMINAL'
    END,
    outcome = CASE NEW.status
      WHEN 'COMPLETED' THEN 'success'
      WHEN 'FAILED' THEN 'failed'
      WHEN 'CANCELLED' THEN 'cancelled'
      WHEN 'INTERRUPTED' THEN 'interrupted'
      ELSE NULL
    END
  WHERE step_id = NEW.step_id;
END;

CREATE TRIGGER steps_sync_lifecycle_update
AFTER UPDATE OF status ON steps
BEGIN
  UPDATE steps SET
    state = CASE NEW.status
      WHEN 'MODEL_STREAMING' THEN 'RUNNING'
      WHEN 'WAITING_CALLS' THEN 'WAITING'
      ELSE 'TERMINAL'
    END,
    outcome = CASE NEW.status
      WHEN 'COMPLETED' THEN 'success'
      WHEN 'FAILED' THEN 'failed'
      WHEN 'CANCELLED' THEN 'cancelled'
      WHEN 'INTERRUPTED' THEN 'interrupted'
      ELSE NULL
    END
  WHERE step_id = NEW.step_id;
END;

CREATE TRIGGER model_attempts_sync_lifecycle_insert
AFTER INSERT ON model_attempts
BEGIN
  UPDATE model_attempts SET
    state = CASE NEW.status
      WHEN 'PREPARED' THEN 'PREPARED'
      WHEN 'STREAMING' THEN 'RUNNING'
      ELSE 'TERMINAL'
    END,
    outcome = CASE NEW.status
      WHEN 'COMPLETED' THEN 'success'
      WHEN 'FAILED' THEN 'failed'
      WHEN 'CANCELLED' THEN 'cancelled'
      WHEN 'INTERRUPTED' THEN 'interrupted'
      ELSE NULL
    END
  WHERE attempt_id = NEW.attempt_id;
END;

CREATE TRIGGER model_attempts_sync_lifecycle_update
AFTER UPDATE OF status ON model_attempts
BEGIN
  UPDATE model_attempts SET
    state = CASE NEW.status
      WHEN 'PREPARED' THEN 'PREPARED'
      WHEN 'STREAMING' THEN 'RUNNING'
      ELSE 'TERMINAL'
    END,
    outcome = CASE NEW.status
      WHEN 'COMPLETED' THEN 'success'
      WHEN 'FAILED' THEN 'failed'
      WHEN 'CANCELLED' THEN 'cancelled'
      WHEN 'INTERRUPTED' THEN 'interrupted'
      ELSE NULL
    END
  WHERE attempt_id = NEW.attempt_id;
END;

CREATE TRIGGER calls_sync_lifecycle_insert
AFTER INSERT ON calls
BEGIN
  UPDATE calls SET
    lifecycle_state = CASE NEW.state
      WHEN 'WAITING_REVIEW' THEN 'WAITING'
      WHEN 'WAITING_USER' THEN 'WAITING'
      WHEN 'QUEUED' THEN 'QUEUED'
      WHEN 'EXECUTING' THEN 'RUNNING'
      ELSE 'TERMINAL'
    END,
    wait_reason = CASE NEW.state
      WHEN 'WAITING_REVIEW' THEN 'policy_review'
      WHEN 'WAITING_USER' THEN 'user_input'
      ELSE NULL
    END
  WHERE call_id = NEW.call_id;
END;

CREATE TRIGGER calls_sync_lifecycle_update
AFTER UPDATE OF state ON calls
BEGIN
  UPDATE calls SET
    lifecycle_state = CASE NEW.state
      WHEN 'WAITING_REVIEW' THEN 'WAITING'
      WHEN 'WAITING_USER' THEN 'WAITING'
      WHEN 'QUEUED' THEN 'QUEUED'
      WHEN 'EXECUTING' THEN 'RUNNING'
      ELSE 'TERMINAL'
    END,
    wait_reason = CASE NEW.state
      WHEN 'WAITING_REVIEW' THEN 'policy_review'
      WHEN 'WAITING_USER' THEN 'user_input'
      ELSE NULL
    END
  WHERE call_id = NEW.call_id;
END;

CREATE INDEX idx_runs_state ON runs(session_id, state);
CREATE INDEX idx_steps_run_state ON steps(run_id, state);
CREATE INDEX idx_attempts_step_state ON model_attempts(step_id, state);
CREATE INDEX idx_calls_lifecycle_state ON calls(lifecycle_state, call_ordinal);

INSERT INTO schema_migrations(owner_id, version, name, applied_at)
VALUES ('core', 7, 'lifecycle-state-outcome', '1970-01-01T00:00:00.000Z');
