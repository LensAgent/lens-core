import { fail } from '../../core/domain.js'
import type { Sqlite } from '../database.js'

const sources = {
  workspaces: 'workspaces w WHERE w.project_id = ?',
  tasks: 'tasks t WHERE t.project_id = ? AND t.archived_at IS NULL',
  sessions: 'sessions s JOIN tasks t ON t.id = s.task_id WHERE t.project_id = ? AND s.archived_at IS NULL',
  agents: "agents a JOIN tasks t ON t.id = a.task_id WHERE t.project_id = ? AND a.state != 'STOPPED'",
  runs: "runs r JOIN agents a ON a.id = r.agent_id JOIN tasks t ON t.id = a.task_id WHERE t.project_id = ? AND r.state != 'TERMINAL'",
  calls: "calls c WHERE c.project_id = ? AND c.state != 'TERMINAL'"
}
const count = 'SELECT ' + Object.values(sources).map(source => `(SELECT COUNT(*) FROM ${source})`).join(' + ') + ' AS total'

export function runtimeSnapshotRows(db: Sqlite, projectId: string, maximum: number) {
  const { total } = db.prepare(count).get(...Object.keys(sources).map(() => projectId)) as { total: number }
  if (total > maximum) fail('SNAPSHOT_TOO_LARGE', 503, 'The runtime Snapshot exceeds its configured bound.', { count: total, maximum })
  const rows = (columns: string, source: string, order: string) =>
    db.prepare(`SELECT ${columns} FROM ${source} ORDER BY ${order}`).all(projectId) as Record<string, unknown>[]
  return {
    workspaces: rows('w.*', sources.workspaces, 'w.is_default DESC, w.name, w.id'),
    tasks: rows('t.*', sources.tasks, 't.updated_at DESC'),
    sessions: rows('s.*', sources.sessions, 's.updated_at DESC'),
    agents: rows('a.*', sources.agents, 'a.updated_at DESC'),
    runs: rows('r.*', sources.runs, 'r.updated_at DESC'),
    calls: rows('c.*', sources.calls, 'c.updated_at DESC')
  }
}
