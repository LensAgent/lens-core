PRAGMA foreign_keys = ON;

CREATE TABLE projects (
  project_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  root TEXT NOT NULL,
  archived_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision BETWEEN 0 AND 9007199254740991)
) STRICT;

CREATE TABLE sessions (
  session_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE RESTRICT,
  task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
  root_agent_id TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  archived_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision BETWEEN 0 AND 9007199254740991)
) STRICT;

INSERT INTO projects(project_id, name, root, created_at, updated_at)
VALUES ('project:default', 'Project', '.', '1970-01-01T00:00:00.000Z', '1970-01-01T00:00:00.000Z');

ALTER TABLE tasks ADD COLUMN project_id TEXT
  REFERENCES projects(project_id) ON DELETE RESTRICT;

UPDATE tasks
SET project_id = 'project:default'
WHERE project_id IS NULL;

ALTER TABLE agents ADD COLUMN session_id TEXT
  REFERENCES sessions(session_id) ON DELETE RESTRICT;

INSERT INTO sessions(
  session_id, project_id, task_id, root_agent_id, title, created_at, updated_at
)
SELECT runtime.session_id, 'project:default', agent.task_id, agent.agent_id, agent.name,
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

CREATE INDEX idx_tasks_project_archive
  ON tasks(project_id, archived_at, updated_at, task_id);
CREATE INDEX idx_sessions_task_order
  ON sessions(task_id, created_at, session_id);
CREATE INDEX idx_sessions_project_order
  ON sessions(project_id, created_at, session_id);
CREATE INDEX idx_agents_session_order
  ON agents(session_id, created_seq, agent_id);

INSERT INTO schema_migrations(owner_id, version, name, applied_at)
VALUES ('core', 9, 'project-session-hierarchy', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
