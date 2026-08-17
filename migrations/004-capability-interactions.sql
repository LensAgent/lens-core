PRAGMA foreign_keys = ON;

ALTER TABLE calls ADD COLUMN user_prompt_json TEXT;

CREATE TABLE agent_plans (
  agent_id TEXT PRIMARY KEY REFERENCES agents(agent_id) ON DELETE CASCADE,
  plan_json TEXT NOT NULL,
  explanation TEXT,
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision BETWEEN 0 AND 9007199254740991),
  updated_at TEXT NOT NULL
) STRICT;

INSERT INTO schema_migrations(owner_id, version, name, applied_at)
VALUES ('core', 4, 'capability-interactions', '1970-01-01T00:00:00.000Z');
