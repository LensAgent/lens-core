PRAGMA foreign_keys = ON;

ALTER TABLE model_attempts ADD COLUMN work_context_revision INTEGER NOT NULL DEFAULT 0
  CHECK (work_context_revision BETWEEN 0 AND 9007199254740991);
ALTER TABLE model_attempts ADD COLUMN work_context_digest TEXT NOT NULL
  DEFAULT 'sha256:0000000000000000000000000000000000000000000000000000000000000000';
ALTER TABLE model_attempts ADD COLUMN request_context_frame_digest TEXT NOT NULL
  DEFAULT 'sha256:0000000000000000000000000000000000000000000000000000000000000000';
ALTER TABLE model_attempts ADD COLUMN token_estimate_json TEXT NOT NULL
  DEFAULT '{"value":null,"confidence":"unknown","estimator_id":"migration","estimator_version":"0","input_digest":"sha256:0000000000000000000000000000000000000000000000000000000000000000","input_threshold_tokens":null}';

ALTER TABLE projection_decisions ADD COLUMN full_context_revision INTEGER NOT NULL DEFAULT 0
  CHECK (full_context_revision BETWEEN 0 AND 9007199254740991);
ALTER TABLE projection_decisions ADD COLUMN full_context_high_water INTEGER NOT NULL DEFAULT 0
  CHECK (full_context_high_water BETWEEN 0 AND 9007199254740991);
ALTER TABLE projection_decisions ADD COLUMN work_context_source_digest TEXT NOT NULL
  DEFAULT 'sha256:0000000000000000000000000000000000000000000000000000000000000000';
ALTER TABLE projection_decisions ADD COLUMN request_context_frame_digest TEXT NOT NULL
  DEFAULT 'sha256:0000000000000000000000000000000000000000000000000000000000000000';
ALTER TABLE projection_decisions ADD COLUMN estimator_id TEXT NOT NULL DEFAULT 'migration';
ALTER TABLE projection_decisions ADD COLUMN estimator_version TEXT NOT NULL DEFAULT '0';

INSERT INTO schema_migrations(owner_id, version, name, applied_at)
VALUES ('core', 3, 'context-streams', '1970-01-01T00:00:00.000Z');
