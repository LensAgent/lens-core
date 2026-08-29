PRAGMA foreign_keys = ON;

ALTER TABLE agent_sessions ADD COLUMN pending_revision INTEGER NOT NULL DEFAULT 0
  CHECK (pending_revision BETWEEN 0 AND 9007199254740991);

ALTER TABLE pending_messages ADD COLUMN revision INTEGER NOT NULL DEFAULT 0
  CHECK (revision BETWEEN 0 AND 9007199254740991);

CREATE INDEX idx_artifacts_created
  ON artifacts(created_at, artifact_id);

INSERT INTO schema_migrations(owner_id, version, name, applied_at)
VALUES ('core', 10, 'control-surface', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
