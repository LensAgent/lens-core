PRAGMA foreign_keys = ON;

CREATE TABLE workspaces (
  workspace_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  root TEXT NOT NULL,
  archived_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision BETWEEN 0 AND 9007199254740991)
) STRICT;

CREATE TABLE sessions (
  session_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE RESTRICT,
  task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
  root_agent_id TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  archived_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision BETWEEN 0 AND 9007199254740991)
) STRICT;

INSERT INTO workspaces(workspace_id, name, root, created_at, updated_at)
VALUES ('workspace:default', 'Workspace', '.', '1970-01-01T00:00:00.000Z', '1970-01-01T00:00:00.000Z');

ALTER TABLE tasks ADD COLUMN workspace_id TEXT
  REFERENCES workspaces(workspace_id) ON DELETE RESTRICT;

UPDATE tasks
SET workspace_id = 'workspace:default'
WHERE workspace_id IS NULL;

ALTER TABLE agents ADD COLUMN session_id TEXT
  REFERENCES sessions(session_id) ON DELETE RESTRICT;

INSERT INTO sessions(
  session_id, workspace_id, task_id, root_agent_id, title, created_at, updated_at
)
SELECT runtime.session_id, 'workspace:default', agent.task_id, agent.agent_id, agent.name,
  runtime.created_at, runtime.updated_at
FROM agent_sessions AS runtime
JOIN agents AS agent ON agent.agent_id = runtime.agent_id
WHERE agent.parent_agent_id IS NULL;

UPDATE agents
SET session_id = (
  SELECT session_id
  FROM sessions
  WHERE root_agent_id = agents.agent_id
)
WHERE parent_agent_id IS NULL;

WITH RECURSIVE session_map(agent_id, session_id) AS (
  SELECT root.agent_id, root.session_id
  FROM agents AS root
  WHERE root.parent_agent_id IS NULL
  UNION ALL
  SELECT child.agent_id, session_map.session_id
  FROM agents AS child
  JOIN session_map ON session_map.agent_id = child.parent_agent_id
)
UPDATE agents
SET session_id = (
  SELECT session_map.session_id
  FROM session_map
  WHERE session_map.agent_id = agents.agent_id
)
WHERE EXISTS (
  SELECT 1
  FROM session_map
  WHERE session_map.agent_id = agents.agent_id
);

CREATE INDEX idx_tasks_workspace_archive
  ON tasks(workspace_id, archived_at, updated_at, task_id);
CREATE INDEX idx_sessions_task_order
  ON sessions(task_id, created_at, session_id);
CREATE INDEX idx_sessions_workspace_order
  ON sessions(workspace_id, created_at, session_id);
CREATE INDEX idx_agents_session_order
  ON agents(session_id, created_seq, agent_id);

INSERT INTO schema_migrations(owner_id, version, name, applied_at)
VALUES ('core', 9, 'workspace-session-hierarchy', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
