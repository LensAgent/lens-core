import { chmodSync, mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import Database from 'better-sqlite3'
import { id, now } from '../core/codec.js'
import { fail, LensError } from '../core/domain.js'
import { DATABASE_FORMAT_VERSION, PAYLOAD_COLUMNS, schema, STATE_TABLES } from './schema.js'
import { decodeText, encodeText } from './compression.js'

export type Sqlite = Database.Database
export type SqliteStatement = Database.Statement

function assertDatabaseFormat(database: Sqlite): boolean {
  const tables = database.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as readonly { readonly name: string }[]
  const version = database.pragma('user_version', { simple: true })
  if (tables.length === 0 && version === 0) return true
  if (version !== DATABASE_FORMAT_VERSION) fail('DATABASE_FORMAT_UNSUPPORTED', 503, 'This database uses an unsupported storage format. Use a new data directory and preserve the old database.')
  if (database.pragma('auto_vacuum', { simple: true }) !== 2) fail('DATABASE_FORMAT_UNSUPPORTED', 503, 'This database does not support incremental storage reclamation. Use a new data directory and preserve the old database.')
  const tableInfo = database.prepare('PRAGMA table_list').all() as readonly { readonly name: string; readonly strict: number }[]
  if (!tableInfo.some(entry => entry.name === 'storage_cold_scopes' && entry.strict === 1)) fail('DATABASE_FORMAT_UNSUPPORTED', 503, 'The database is missing cold scope ownership.')
  const coldScopeColumns = database.prepare('PRAGMA table_info(storage_cold_scopes)').all() as readonly { readonly name: string; readonly type: string; readonly pk: number }[]
  if (!coldScopeColumns.some(column => column.name === 'scope' && column.type === 'TEXT' && column.pk === 1)) fail('DATABASE_FORMAT_UNSUPPORTED', 503, 'The database cold scope index is invalid.')
  for (const table of STATE_TABLES) {
    if (!tableInfo.some((entry) => entry.name === table && entry.strict === 1)) {
      fail('DATABASE_FORMAT_UNSUPPORTED', 503, `The database is missing the required STRICT table ${table}.`)
    }
    const columns = database.prepare(`PRAGMA table_info(${table})`).all() as readonly { readonly name: string; readonly type: string }[]
    if (table === 'projects' && !columns.some(entry => entry.name === 'max_subagent_depth' && entry.type === 'INTEGER')) {
      fail('DATABASE_FORMAT_UNSUPPORTED', 503, 'The database is missing the Project Subagent depth limit.')
    }
    if (table === 'ingress_requests' && !columns.some(entry => entry.name === 'scope_key' && entry.type === 'TEXT')) {
      fail('DATABASE_FORMAT_UNSUPPORTED', 503, 'The database is missing ingress storage ownership.')
    }
    if (table === 'ingress_requests' && ['response_pruned_at', 'result_reference_json'].some(name => !columns.some(entry => entry.name === name && entry.type === 'TEXT'))) {
      fail('DATABASE_FORMAT_UNSUPPORTED', 503, 'The database is missing ingress retention metadata.')
    }
    if (table === 'model_attempts' && ['request_snapshot_state', 'request_snapshot_pruned_at'].some(name => !columns.some(entry => entry.name === name && entry.type === 'TEXT'))) {
      fail('DATABASE_FORMAT_UNSUPPORTED', 503, 'The database is missing model request retention metadata.')
    }
    for (const column of PAYLOAD_COLUMNS[table] ?? []) {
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
    if (isNew) {
      database.pragma(`user_version = ${DATABASE_FORMAT_VERSION}`)
      if (process.platform !== 'win32') {
        try { chmodSync(path, 0o600) } catch { /* Best-effort on filesystems without POSIX modes. */ }
      }
    }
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
