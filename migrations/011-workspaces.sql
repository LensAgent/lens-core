PRAGMA foreign_keys = ON;

CREATE TABLE workspaces (
  workspace_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision BETWEEN 0 AND 9007199254740991),
  UNIQUE (project_id, name)
) STRICT;

CREATE TABLE workspace_paths (
  workspace_path_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  path_ordinal INTEGER NOT NULL CHECK (path_ordinal BETWEEN 0 AND 9007199254740991),
  created_at TEXT NOT NULL,
  UNIQUE (workspace_id, path),
  UNIQUE (workspace_id, path_ordinal)
) STRICT;

CREATE UNIQUE INDEX idx_workspaces_one_default
  ON workspaces(project_id)
  WHERE is_default = 1;
CREATE INDEX idx_workspaces_project_order
  ON workspaces(project_id, created_at, workspace_id);
CREATE INDEX idx_workspace_paths_workspace_order
  ON workspace_paths(workspace_id, path_ordinal, workspace_path_id);

ALTER TABLE agents ADD COLUMN workspace_id TEXT
  REFERENCES workspaces(workspace_id) ON DELETE RESTRICT;

INSERT INTO workspaces(
  workspace_id, project_id, name, is_default, created_at, updated_at
)
SELECT
  'workspace:' || project_id, project_id, 'Default Workspace', 1,
  created_at, updated_at
FROM projects;

INSERT INTO workspace_paths(
  workspace_path_id, workspace_id, path, path_ordinal, created_at
)
SELECT
  'workspace-path:' || project_id, 'workspace:' || project_id, root, 0,
  created_at
FROM projects;

UPDATE agents
SET workspace_id = (
  SELECT 'workspace:' || tasks.project_id
  FROM tasks
  WHERE tasks.task_id = agents.task_id
)
WHERE workspace_id IS NULL;

INSERT INTO schema_migrations(owner_id, version, name, applied_at)
VALUES ('core', 11, 'workspaces', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
