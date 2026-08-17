PRAGMA foreign_keys = ON;

ALTER TABLE calls ADD COLUMN adapter_state_json TEXT;

INSERT INTO schema_migrations(owner_id, version, name, applied_at)
VALUES ('core', 5, 'mcp-mrtr', '1970-01-01T00:00:00.000Z');
