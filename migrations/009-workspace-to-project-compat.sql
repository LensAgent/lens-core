PRAGMA defer_foreign_keys = ON;

ALTER TABLE workspaces RENAME TO projects;
ALTER TABLE projects RENAME COLUMN workspace_id TO project_id;
ALTER TABLE tasks RENAME COLUMN workspace_id TO project_id;
ALTER TABLE sessions RENAME COLUMN workspace_id TO project_id;

UPDATE tasks
SET project_id = 'project:' || substr(project_id, length('workspace:') + 1)
WHERE project_id LIKE 'workspace:%';

UPDATE sessions
SET project_id = 'project:' || substr(project_id, length('workspace:') + 1)
WHERE project_id LIKE 'workspace:%';

UPDATE projects
SET
  project_id = 'project:' || substr(project_id, length('workspace:') + 1),
  name = CASE
    WHEN project_id = 'workspace:default' AND name = 'Workspace' THEN 'Project'
    ELSE name
  END
WHERE project_id LIKE 'workspace:%';

DROP INDEX idx_tasks_workspace_archive;
DROP INDEX idx_sessions_workspace_order;

CREATE INDEX idx_tasks_project_archive
  ON tasks(project_id, archived_at, updated_at, task_id);
CREATE INDEX idx_sessions_project_order
  ON sessions(project_id, created_at, session_id);

UPDATE schema_migrations
SET name = 'project-session-hierarchy'
WHERE owner_id = 'core' AND version = 9;
