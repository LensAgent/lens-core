PRAGMA foreign_keys = ON;

CREATE TABLE frontend_ingress_requests (
  client_id TEXT NOT NULL,
  route TEXT NOT NULL,
  request_id TEXT NOT NULL,
  request_digest TEXT NOT NULL,
  task_id TEXT REFERENCES tasks(task_id) ON DELETE CASCADE,
  response_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (client_id, route, request_id)
) STRICT;

CREATE INDEX idx_frontend_ingress_task ON frontend_ingress_requests(task_id);

INSERT INTO schema_migrations(owner_id, version, name, applied_at)
VALUES ('core', 2, 'frontend-api', '1970-01-01T00:00:00.000Z');
