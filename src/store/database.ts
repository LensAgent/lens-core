import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import Database from 'better-sqlite3'
import { id, now } from '../core/codec.js'
import { fail, LensError } from '../core/domain.js'
import { DATABASE_FORMAT_VERSION, PAYLOAD_COLUMNS, schema, STATE_TABLES } from './schema.js'
import { decodeText, encodeText } from './compression.js'

export type Sqlite = Database.Database

function assertDatabaseFormat(database: Sqlite): boolean {
  const tables = database.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as readonly { readonly name: string }[]
  const version = database.pragma('user_version', { simple: true })
  if (tables.length === 0 && version === 0) return true
  if (version !== 3 && version !== 4 && version !== 5 && version !== 6 && version !== 7 && version !== 8 && version !== 9 && version !== 10 && version !== 11 && version !== 12 && version !== 13 && version !== 14 && version !== 15 && version !== DATABASE_FORMAT_VERSION) fail('DATABASE_FORMAT_UNSUPPORTED', 503, 'This database uses an unsupported storage format. Use a new data directory and preserve the old database.')
  if (database.pragma('auto_vacuum', { simple: true }) !== 2) fail('DATABASE_FORMAT_UNSUPPORTED', 503, 'This database does not support incremental storage reclamation. Use a new data directory and preserve the old database.')
  const tableInfo = database.prepare('PRAGMA table_list').all() as readonly { readonly name: string; readonly strict: number }[]
  if (!tableInfo.some(entry => entry.name === 'storage_cold_scopes' && entry.strict === 1)) fail('DATABASE_FORMAT_UNSUPPORTED', 503, 'The database is missing cold scope ownership.')
  const coldScopeColumns = database.prepare('PRAGMA table_info(storage_cold_scopes)').all() as readonly { readonly name: string; readonly type: string; readonly pk: number }[]
  if (!coldScopeColumns.some(column => column.name === 'scope' && column.type === 'TEXT' && column.pk === 1)) fail('DATABASE_FORMAT_UNSUPPORTED', 503, 'The database cold scope index is invalid.')
  for (const table of STATE_TABLES) {
    if (table === 'project_disabled_skills' && version < 6 && !tableInfo.some(entry => entry.name === table)) continue
    if (table === 'agent_idle_compactions' && version < 10 && !tableInfo.some(entry => entry.name === table)) continue
    if (table === 'side_questions' && version < 11 && !tableInfo.some(entry => entry.name === table)) continue
    if (table === 'git_worktrees' && version < 12 && !tableInfo.some(entry => entry.name === table)) continue
    if (table === 'provider_model_catalogs' && version < 13 && !tableInfo.some(entry => entry.name === table)) continue
    if (table === 'community_model_catalogs' && version < 14 && !tableInfo.some(entry => entry.name === table)) continue
    if (!tableInfo.some((entry) => entry.name === table && entry.strict === 1)) {
      fail('DATABASE_FORMAT_UNSUPPORTED', 503, `The database is missing the required STRICT table ${table}.`)
    }
    const columns = database.prepare(`PRAGMA table_info(${table})`).all() as readonly { readonly name: string; readonly type: string }[]
    if (table === 'projects' && version >= 7 && !columns.some(entry => entry.name === 'max_subagent_depth' && entry.type === 'INTEGER')) {
      fail('DATABASE_FORMAT_UNSUPPORTED', 503, 'The database is missing the Project Subagent depth limit.')
    }
    if (table === 'ingress_requests' && !columns.some(entry => entry.name === 'scope_key' && entry.type === 'TEXT')) {
      fail('DATABASE_FORMAT_UNSUPPORTED', 503, 'The database is missing ingress storage ownership.')
    }
    if (table === 'ingress_requests' && version >= 8 && ['response_pruned_at', 'result_reference_json'].some(name => !columns.some(entry => entry.name === name && entry.type === 'TEXT'))) {
      fail('DATABASE_FORMAT_UNSUPPORTED', 503, 'The database is missing ingress retention metadata.')
    }
    if (table === 'model_attempts' && version >= 9 && ['request_snapshot_state', 'request_snapshot_pruned_at'].some(name => !columns.some(entry => entry.name === name && entry.type === 'TEXT'))) {
      fail('DATABASE_FORMAT_UNSUPPORTED', 503, 'The database is missing model request retention metadata.')
    }
    for (const column of PAYLOAD_COLUMNS[table] ?? []) {
      if ((version === 3 || version === 4) && column === 'authorization_json') continue
      if (!columns.some((entry) => entry.name === column && entry.type === 'ANY')) {
        fail('DATABASE_FORMAT_UNSUPPORTED', 503, `The database payload ${table}.${column} must use the hot TEXT / cold zstd ANY format.`)
      }
    }
  }
  return false
}

export function openDatabase(root: string, file: string): Sqlite {
  const path = resolve(root, file)
  mkdirSync(dirname(path), { recursive: true })
  let database: Sqlite | undefined
  try {
    database = new Database(path)
    const isNew = assertDatabaseFormat(database)
    // This must precede the first table; changing an existing database would require a full VACUUM.
    if (isNew) database.pragma('auto_vacuum = INCREMENTAL')
    database.function('zstd_decode_text', { deterministic: true }, (value: unknown) => value === null ? null : decodeText(value))
    database.function('zstd_encode_text', { deterministic: true }, (value: unknown) => {
      if (value === null) return null
      if (typeof value !== 'string') fail('DATABASE_CORRUPT', 503, 'A SQL payload encoder requires text.')
      return encodeText(value)
    })
    database.exec(schema)
    // This expression index needs the connection's logical TEXT/zstd decoder.
    database.exec(`CREATE INDEX IF NOT EXISTS assistant_message_step ON messages(agent_id,
      json_extract(zstd_decode_text(metadata_json), '$.source_step_id')) WHERE role = 'assistant'`)
    const db = database
    db.transaction(() => {
      if (!isNew && db.pragma('user_version', { simple: true }) === 3) {
        db.exec('ALTER TABLE agents DROP COLUMN workspace_id')
      }
      if (!isNew && Number(db.pragma('user_version', { simple: true })) < 5) {
        for (const table of ['runs', 'calls']) {
          db.exec(`ALTER TABLE ${table} ADD COLUMN authorization_json ANY CHECK (authorization_json IS NULL OR typeof(authorization_json) IN ('text', 'blob'))`)
        }
      }
      if (!isNew && Number(db.pragma('user_version', { simple: true })) < 7) {
        db.exec('ALTER TABLE projects ADD COLUMN max_subagent_depth INTEGER NOT NULL DEFAULT 4 CHECK (max_subagent_depth >= 0)')
      }
      if (!isNew && Number(db.pragma('user_version', { simple: true })) < 8) {
        db.exec('ALTER TABLE ingress_requests ADD COLUMN response_pruned_at TEXT; ALTER TABLE ingress_requests ADD COLUMN result_reference_json TEXT')
      }
      if (!isNew && Number(db.pragma('user_version', { simple: true })) < 9) {
        db.exec("ALTER TABLE model_attempts ADD COLUMN request_snapshot_state TEXT NOT NULL DEFAULT 'present' CHECK (request_snapshot_state IN ('present', 'pruned')); ALTER TABLE model_attempts ADD COLUMN request_snapshot_pruned_at TEXT")
      }
      db.exec('CREATE INDEX IF NOT EXISTS ingress_response_retention ON ingress_requests(response_pruned_at, created_at)')
      db.exec('CREATE INDEX IF NOT EXISTS attempts_by_agent ON model_attempts(agent_id); CREATE INDEX IF NOT EXISTS attempts_by_model ON model_attempts(agent_id, kind, model); CREATE INDEX IF NOT EXISTS attempt_request_retention ON model_attempts(request_snapshot_state, state, updated_at); CREATE INDEX IF NOT EXISTS calls_by_attempt_state ON calls(attempt_id, state)')
      if (!isNew && Number(db.pragma('user_version', { simple: true })) < 15) {
        if (!db.prepare("SELECT 1 FROM pragma_table_info('calls') WHERE name = 'delivery'").get()) {
          db.exec("ALTER TABLE calls ADD COLUMN delivery TEXT NOT NULL DEFAULT 'foreground' CHECK (delivery IN ('foreground','background','notified'))")
        }
        for (const [previous, next] of [['capability_search', 'capability_load'], ['subagent_wait', 'wait_agent'],
          ['programmatic_tool_run', 'get_tool_result'], ['programmatic_tool_run', 'wait_tool'], ['programmatic_tool_run', 'cancel_tool']] as const) {
          db.prepare(`INSERT OR IGNORE INTO capability_assignments(agent_id, capability_id, policy, assigned_at)
            SELECT agent_id, ?, CASE WHEN ? IN ('capability_load','wait_agent') THEN policy ELSE 'read_only' END, assigned_at
            FROM capability_assignments WHERE capability_id = ?`).run(next, next, previous)
          db.prepare(`INSERT OR IGNORE INTO capability_loads(agent_id, capability_id, loaded_at)
            SELECT agent_id, ?, loaded_at FROM capability_loads WHERE capability_id = ?`).run(next, previous)
        }
        for (const table of ['capability_loads', 'capability_assignments']) {
          db.exec(`DELETE FROM ${table} WHERE capability_id IN ('read_pdf','revert_call','git_worktree_create','subagent_wait')`)
        }
      }
      if (!isNew && Number(db.pragma('user_version', { simple: true })) < 16) {
        db.exec(`INSERT OR IGNORE INTO capability_assignments(agent_id, capability_id, policy, assigned_at)
          SELECT agent_id, 'list_terminal_sessions', 'read_only', assigned_at FROM capability_assignments WHERE capability_id = 'terminal_command_run';
          INSERT OR IGNORE INTO capability_loads(agent_id, capability_id, loaded_at)
          SELECT agent_id, 'list_terminal_sessions', assigned_at FROM capability_assignments WHERE capability_id = 'list_terminal_sessions'`)
      }
      db.pragma(`user_version = ${DATABASE_FORMAT_VERSION}`)
    })()
    // Preserve policies and load state. Existing plural assignments take precedence.
    db.transaction(() => {
      for (const [previous, next] of [['update_todo', 'todo'], ['update_plan', 'todo'],
        ['wait_tool', 'wait_tools'], ['wait_agent', 'wait_agents'], ['subagent_wait', 'wait_agents']] as const) {
        db.prepare("INSERT OR IGNORE INTO capability_assignments(agent_id, capability_id, policy, assigned_at) SELECT agent_id, ?, policy, assigned_at FROM capability_assignments WHERE capability_id = ?").run(next, previous)
        db.prepare("INSERT OR IGNORE INTO capability_loads(agent_id, capability_id, loaded_at) SELECT agent_id, ?, loaded_at FROM capability_loads WHERE capability_id = ?").run(next, previous)
        db.prepare('DELETE FROM capability_loads WHERE capability_id = ?').run(previous)
        db.prepare('DELETE FROM capability_assignments WHERE capability_id = ?').run(previous)
      }
    })()
    db.transaction(() => {
      for (const previous of ['slash_command_run', 'slash_command_list']) {
        db.prepare("INSERT OR IGNORE INTO capability_assignments(agent_id, capability_id, policy, assigned_at) SELECT agent_id, 'slash_command', policy, assigned_at FROM capability_assignments WHERE capability_id = ?").run(previous)
        db.prepare("INSERT OR IGNORE INTO capability_loads(agent_id, capability_id, loaded_at) SELECT agent_id, 'slash_command', loaded_at FROM capability_loads WHERE capability_id = ?").run(previous)
      }
      db.exec("DELETE FROM capability_loads WHERE capability_id IN ('compact', 'lsp_request', 'slash_command_list', 'slash_command_run'); DELETE FROM capability_assignments WHERE capability_id IN ('compact', 'lsp_request', 'slash_command_list', 'slash_command_run');")
    })()
    db.transaction(() => {
      // Upgrade existing messaging Agents once, without restoring capabilities removed later.
      for (const capabilityId of ['list_agents', 'list_sessions']) {
        db.prepare(`INSERT OR IGNORE INTO capability_assignments(agent_id, capability_id, policy, assigned_at)
          SELECT agent_id, ?, 'read_only', MIN(assigned_at) FROM capability_assignments
          WHERE capability_id IN ('subagent_message', 'subagent_broadcast') GROUP BY agent_id`).run(capabilityId)
        db.prepare(`INSERT OR IGNORE INTO capability_loads(agent_id, capability_id, loaded_at)
          SELECT agent_id, ?, MIN(assigned_at) FROM capability_assignments
          WHERE capability_id IN ('subagent_message', 'subagent_broadcast') GROUP BY agent_id`).run(capabilityId)
      }
      db.exec(`INSERT OR IGNORE INTO capability_assignments(agent_id, capability_id, policy, assigned_at)
        SELECT agent_id, 'agents_send_messages', policy, assigned_at FROM capability_assignments WHERE capability_id = 'subagent_message';
        INSERT OR IGNORE INTO capability_loads(agent_id, capability_id, loaded_at)
        SELECT agent_id, 'agents_send_messages', loaded_at FROM capability_loads WHERE capability_id = 'subagent_message';
        DELETE FROM capability_loads WHERE capability_id IN ('subagent_message', 'subagent_broadcast');
        DELETE FROM capability_assignments WHERE capability_id IN ('subagent_message', 'subagent_broadcast');`)
    })()
    database.prepare('INSERT OR IGNORE INTO instance(id, epoch, state_revision, created_at) VALUES (1, ?, 0, ?)')
      .run(id('instance'), now())
    return database
  } catch (error) {
    database?.close()
    if (error instanceof LensError) throw error
    fail('DATABASE_UNAVAILABLE', 503, 'The database could not be opened.', {
      reason: error instanceof Error ? error.message : String(error)
    })
  }
}
