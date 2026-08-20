PRAGMA foreign_keys = ON;

-- Migration 007 introduced canonical lifecycle columns while legacy writers
-- were still active. From this migration onward, canonical columns are the
-- authority and the pre-v1 columns are maintained only as compatibility shadows.
DROP TRIGGER IF EXISTS runs_sync_lifecycle_insert;
DROP TRIGGER IF EXISTS runs_sync_lifecycle_update;
DROP TRIGGER IF EXISTS steps_sync_lifecycle_insert;
DROP TRIGGER IF EXISTS steps_sync_lifecycle_update;
DROP TRIGGER IF EXISTS model_attempts_sync_lifecycle_insert;
DROP TRIGGER IF EXISTS model_attempts_sync_lifecycle_update;
DROP TRIGGER IF EXISTS calls_sync_lifecycle_insert;
DROP TRIGGER IF EXISTS calls_sync_lifecycle_update;

CREATE TRIGGER runs_sync_legacy_insert
AFTER INSERT ON runs
BEGIN
  UPDATE runs SET status = CASE NEW.state
    WHEN 'READY' THEN 'READY'
    WHEN 'RUNNING' THEN 'RUNNING'
    WHEN 'WAITING' THEN 'WAITING'
    ELSE CASE NEW.outcome
      WHEN 'success' THEN 'COMPLETED'
      WHEN 'cancelled' THEN 'CANCELLED'
      WHEN 'interrupted' THEN 'INTERRUPTED'
      ELSE 'FAILED'
    END
  END WHERE run_id = NEW.run_id;
END;

CREATE TRIGGER runs_sync_legacy_update
AFTER UPDATE OF state, outcome ON runs
BEGIN
  UPDATE runs SET status = CASE NEW.state
    WHEN 'READY' THEN 'READY'
    WHEN 'RUNNING' THEN 'RUNNING'
    WHEN 'WAITING' THEN 'WAITING'
    ELSE CASE NEW.outcome
      WHEN 'success' THEN 'COMPLETED'
      WHEN 'cancelled' THEN 'CANCELLED'
      WHEN 'interrupted' THEN 'INTERRUPTED'
      ELSE 'FAILED'
    END
  END WHERE run_id = NEW.run_id;
END;

CREATE TRIGGER steps_sync_legacy_insert
AFTER INSERT ON steps
BEGIN
  UPDATE steps SET status = CASE NEW.state
    WHEN 'RUNNING' THEN 'MODEL_STREAMING'
    WHEN 'WAITING' THEN 'WAITING_CALLS'
    ELSE CASE NEW.outcome
      WHEN 'success' THEN 'COMPLETED'
      WHEN 'cancelled' THEN 'CANCELLED'
      WHEN 'interrupted' THEN 'INTERRUPTED'
      ELSE 'FAILED'
    END
  END WHERE step_id = NEW.step_id;
END;

CREATE TRIGGER steps_sync_legacy_update
AFTER UPDATE OF state, outcome ON steps
BEGIN
  UPDATE steps SET status = CASE NEW.state
    WHEN 'RUNNING' THEN 'MODEL_STREAMING'
    WHEN 'WAITING' THEN 'WAITING_CALLS'
    ELSE CASE NEW.outcome
      WHEN 'success' THEN 'COMPLETED'
      WHEN 'cancelled' THEN 'CANCELLED'
      WHEN 'interrupted' THEN 'INTERRUPTED'
      ELSE 'FAILED'
    END
  END WHERE step_id = NEW.step_id;
END;

CREATE TRIGGER model_attempts_sync_legacy_insert
AFTER INSERT ON model_attempts
BEGIN
  UPDATE model_attempts SET status = CASE NEW.state
    WHEN 'PREPARED' THEN 'PREPARED'
    WHEN 'RUNNING' THEN 'STREAMING'
    ELSE CASE NEW.outcome
      WHEN 'success' THEN 'COMPLETED'
      WHEN 'cancelled' THEN 'CANCELLED'
      WHEN 'interrupted' THEN 'INTERRUPTED'
      ELSE 'FAILED'
    END
  END WHERE attempt_id = NEW.attempt_id;
END;

CREATE TRIGGER model_attempts_sync_legacy_update
AFTER UPDATE OF state, outcome ON model_attempts
BEGIN
  UPDATE model_attempts SET status = CASE NEW.state
    WHEN 'PREPARED' THEN 'PREPARED'
    WHEN 'RUNNING' THEN 'STREAMING'
    ELSE CASE NEW.outcome
      WHEN 'success' THEN 'COMPLETED'
      WHEN 'cancelled' THEN 'CANCELLED'
      WHEN 'interrupted' THEN 'INTERRUPTED'
      ELSE 'FAILED'
    END
  END WHERE attempt_id = NEW.attempt_id;
END;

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

DROP INDEX IF EXISTS idx_one_live_run_per_session;
DROP INDEX IF EXISTS idx_one_live_attempt_per_step;
DROP INDEX IF EXISTS idx_one_live_attempt_per_operation;

CREATE UNIQUE INDEX idx_one_live_run_per_session ON runs(session_id)
  WHERE state IN ('READY', 'RUNNING', 'WAITING');
CREATE UNIQUE INDEX idx_one_live_attempt_per_step ON model_attempts(step_id)
  WHERE attempt_kind = 'agent' AND state IN ('PREPARED', 'RUNNING');
CREATE UNIQUE INDEX idx_one_live_attempt_per_operation ON model_attempts(attempt_kind, operation_id)
  WHERE operation_id IS NOT NULL AND state IN ('PREPARED', 'RUNNING');

INSERT INTO schema_migrations(owner_id, version, name, applied_at)
VALUES ('core', 8, 'canonical-lifecycle-authority', '1970-01-01T00:00:00.000Z');
