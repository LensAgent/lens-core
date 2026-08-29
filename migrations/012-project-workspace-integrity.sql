PRAGMA foreign_keys = ON;

ALTER TABLE calls ADD COLUMN workspace_id TEXT
  REFERENCES workspaces(workspace_id) ON DELETE RESTRICT;

UPDATE calls
SET workspace_id = (
  SELECT workspace_id FROM workspaces WHERE is_default = 1 ORDER BY created_at, workspace_id LIMIT 1
)
WHERE source = 'user' AND workspace_id IS NULL;

CREATE INDEX idx_calls_workspace_lifecycle
  ON calls(workspace_id, lifecycle_state, created_at, call_id)
  WHERE workspace_id IS NOT NULL;

CREATE TRIGGER trg_tasks_project_required_insert
BEFORE INSERT ON tasks
WHEN NEW.project_id IS NULL
  OR NOT EXISTS (SELECT 1 FROM projects WHERE project_id = NEW.project_id)
BEGIN
  SELECT RAISE(ABORT, 'tasks.project_id must reference a Project');
END;

CREATE TRIGGER trg_tasks_project_required_update
BEFORE UPDATE OF project_id ON tasks
WHEN NEW.project_id IS NULL
  OR NOT EXISTS (SELECT 1 FROM projects WHERE project_id = NEW.project_id)
BEGIN
  SELECT RAISE(ABORT, 'tasks.project_id must reference a Project');
END;

CREATE TRIGGER trg_sessions_ownership_insert
BEFORE INSERT ON sessions
WHEN NOT EXISTS (
  SELECT 1 FROM tasks
  WHERE task_id = NEW.task_id AND project_id = NEW.project_id
)
BEGIN
  SELECT RAISE(ABORT, 'Session Project and Task ownership must match');
END;

CREATE TRIGGER trg_sessions_ownership_update
BEFORE UPDATE OF project_id, task_id, root_agent_id ON sessions
WHEN NOT EXISTS (
  SELECT 1 FROM tasks
  WHERE task_id = NEW.task_id AND project_id = NEW.project_id
)
OR (
  EXISTS (SELECT 1 FROM agents WHERE agent_id = NEW.root_agent_id)
  AND NOT EXISTS (
    SELECT 1 FROM agents
    WHERE agent_id = NEW.root_agent_id
      AND task_id = NEW.task_id
      AND session_id = NEW.session_id
      AND parent_agent_id IS NULL
  )
)
BEGIN
  SELECT RAISE(ABORT, 'Session ownership or Root Agent is invalid');
END;

CREATE TRIGGER trg_agents_ownership_insert
BEFORE INSERT ON agents
WHEN NEW.session_id IS NULL
  OR NEW.workspace_id IS NULL
  OR NOT EXISTS (
    SELECT 1
    FROM sessions AS session
    JOIN tasks AS task ON task.task_id = NEW.task_id
    JOIN workspaces AS workspace ON workspace.workspace_id = NEW.workspace_id
    WHERE session.session_id = NEW.session_id
      AND session.task_id = NEW.task_id
      AND session.project_id = task.project_id
      AND workspace.project_id = task.project_id
  )
  OR (NEW.parent_agent_id IS NULL AND NOT EXISTS (
    SELECT 1 FROM sessions
    WHERE session_id = NEW.session_id AND root_agent_id = NEW.agent_id
  ))
  OR (NEW.parent_agent_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM agents AS parent
    WHERE parent.agent_id = NEW.parent_agent_id
      AND parent.task_id = NEW.task_id
      AND parent.session_id = NEW.session_id
  ))
BEGIN
  SELECT RAISE(ABORT, 'Agent Project, Task, Session, Workspace or Parent ownership is invalid');
END;

CREATE TRIGGER trg_agents_ownership_update
BEFORE UPDATE OF task_id, session_id, parent_agent_id, workspace_id ON agents
WHEN NEW.session_id IS NULL
  OR NEW.workspace_id IS NULL
  OR NOT EXISTS (
    SELECT 1
    FROM sessions AS session
    JOIN tasks AS task ON task.task_id = NEW.task_id
    JOIN workspaces AS workspace ON workspace.workspace_id = NEW.workspace_id
    WHERE session.session_id = NEW.session_id
      AND session.task_id = NEW.task_id
      AND session.project_id = task.project_id
      AND workspace.project_id = task.project_id
  )
  OR (NEW.parent_agent_id IS NULL AND NOT EXISTS (
    SELECT 1 FROM sessions
    WHERE session_id = NEW.session_id AND root_agent_id = NEW.agent_id
  ))
  OR (NEW.parent_agent_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM agents AS parent
    WHERE parent.agent_id = NEW.parent_agent_id
      AND parent.task_id = NEW.task_id
      AND parent.session_id = NEW.session_id
  ))
BEGIN
  SELECT RAISE(ABORT, 'Agent Project, Task, Session, Workspace or Parent ownership is invalid');
END;

CREATE TRIGGER trg_direct_calls_workspace_insert
BEFORE INSERT ON calls
WHEN (NEW.source = 'user' AND (
    NEW.workspace_id IS NULL
    OR NOT EXISTS (SELECT 1 FROM workspaces WHERE workspace_id = NEW.workspace_id)
    OR NEW.session_id IS NULL
    OR NOT EXISTS (
      SELECT 1 FROM sessions
      WHERE sessions.session_id = NEW.session_id
        AND sessions.project_id = (
          SELECT project_id FROM workspaces WHERE workspace_id = NEW.workspace_id
        )
    )
  ))
  OR (NEW.source = 'llm' AND (NEW.workspace_id IS NOT NULL OR NEW.session_id IS NOT NULL))
BEGIN
  SELECT RAISE(ABORT, 'Direct Call Workspace ownership is invalid');
END;

CREATE TRIGGER trg_direct_calls_workspace_update
BEFORE UPDATE OF source, workspace_id, session_id ON calls
WHEN (NEW.source = 'user' AND (
    NEW.workspace_id IS NULL
    OR NOT EXISTS (SELECT 1 FROM workspaces WHERE workspace_id = NEW.workspace_id)
    OR NEW.session_id IS NULL
    OR NOT EXISTS (
      SELECT 1 FROM sessions
      WHERE sessions.session_id = NEW.session_id
        AND sessions.project_id = (
          SELECT project_id FROM workspaces WHERE workspace_id = NEW.workspace_id
        )
    )
  ))
  OR (NEW.source = 'llm' AND (NEW.workspace_id IS NOT NULL OR NEW.session_id IS NOT NULL))
BEGIN
  SELECT RAISE(ABORT, 'Direct Call Workspace ownership is invalid');
END;

INSERT INTO schema_migrations(owner_id, version, name, applied_at)
VALUES ('core', 12, 'project-workspace-integrity', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
