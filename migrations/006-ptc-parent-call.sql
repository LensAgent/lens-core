PRAGMA foreign_keys = ON;

ALTER TABLE calls ADD COLUMN parent_call_id TEXT REFERENCES calls(call_id) ON DELETE SET NULL;

CREATE INDEX calls_parent_call_id_idx ON calls(parent_call_id);

INSERT INTO schema_migrations(owner_id, version, name, applied_at)
VALUES ('core', 6, 'ptc-parent-call', '1970-01-01T00:00:00.000Z');
