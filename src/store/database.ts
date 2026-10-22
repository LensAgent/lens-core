import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import Database from 'better-sqlite3'
import { id, now } from '../core/codec.js'
import { fail } from '../core/domain.js'
import { schema } from './schema.js'

export type Sqlite = Database.Database

/**
 * Columns added after a database already existed.
 *
 * `schema.ts` is one idempotent script, which works for `CREATE TABLE IF NOT EXISTS` and not for a new
 * column: SQLite has no `ADD COLUMN IF NOT EXISTS`, so a second start would fail on a duplicate. The
 * alternative was `storage:rebuild`, which discards every Task and Run to add a nullable text column.
 *
 * Each entry has to stay safe to re-run for the life of the file, so this reads the current columns
 * rather than tracking a version. Keep it small: it is a way to add a nullable column, not a migration
 * framework.
 */
const ADDED_COLUMNS: readonly { readonly table: string; readonly column: string; readonly definition: string }[] = [
  { table: 'workspaces', column: 'executor_ref', definition: 'TEXT' },
  { table: 'workspaces', column: 'executor_id', definition: "TEXT NOT NULL DEFAULT 'remote' CHECK (executor_id IN ('local', 'remote'))" },
  { table: 'calls', column: 'auto_review_json', definition: 'TEXT' },
  { table: 'calls', column: 'continuation_json', definition: 'TEXT' },
  // Why a Run failed, not just that it did. `error_code` alone made every Provider rejection, TLS fault
  // and malformed Tool block read as one indistinguishable `RUNTIME_FAILED`, and `RunDetail.error.message`
  // could only repeat the code back.
  { table: 'runs', column: 'error_message', definition: 'TEXT' },
  { table: 'steps', column: 'error_message', definition: 'TEXT' },
  { table: 'context_items', column: 'metadata_json', definition: 'TEXT' },
  { table: 'results', column: 'capture', definition: "TEXT NOT NULL DEFAULT 'unknown'" },
  { table: 'results', column: 'stored', definition: "TEXT NOT NULL DEFAULT 'unknown'" },
  { table: 'model_attempts', column: 'request_json', definition: 'TEXT' },
  { table: 'model_attempts', column: 'observation_json', definition: 'TEXT' }
]

function addColumns(database: Sqlite): void {
  for (const { table, column, definition } of ADDED_COLUMNS) {
    const columns = database.prepare(`PRAGMA table_info(${table})`).all() as readonly { readonly name: string }[]
    if (columns.some((entry) => entry.name === column)) continue
    database.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
  }
}

export function openDatabase(root: string, file: string): Sqlite {
  const path = resolve(root, file)
  mkdirSync(dirname(path), { recursive: true })
  try {
    const database = new Database(path)
    database.exec(schema)
    addColumns(database)
    // Preserve existing checklist assignments; Todo wins, then update_todo, then update_plan.
    database.transaction(() => {
      for (const previous of ['update_todo', 'update_plan']) {
        database.prepare("INSERT OR IGNORE INTO capability_assignments(agent_id, capability_id, policy, assigned_at) SELECT agent_id, 'todo', policy, assigned_at FROM capability_assignments WHERE capability_id = ?").run(previous)
        database.prepare("INSERT OR IGNORE INTO capability_loads(agent_id, capability_id, loaded_at) SELECT agent_id, 'todo', loaded_at FROM capability_loads WHERE capability_id = ?").run(previous)
        database.prepare('DELETE FROM capability_loads WHERE capability_id = ?').run(previous)
        database.prepare('DELETE FROM capability_assignments WHERE capability_id = ?').run(previous)
      }
    })()
    database.transaction(() => {
      for (const previous of ['slash_command_run', 'slash_command_list']) {
        database.prepare("INSERT OR IGNORE INTO capability_assignments(agent_id, capability_id, policy, assigned_at) SELECT agent_id, 'slash_command', policy, assigned_at FROM capability_assignments WHERE capability_id = ?").run(previous)
        database.prepare("INSERT OR IGNORE INTO capability_loads(agent_id, capability_id, loaded_at) SELECT agent_id, 'slash_command', loaded_at FROM capability_loads WHERE capability_id = ?").run(previous)
      }
      database.exec("DELETE FROM capability_loads WHERE capability_id IN ('compact', 'slash_command_list', 'slash_command_run'); DELETE FROM capability_assignments WHERE capability_id IN ('compact', 'slash_command_list', 'slash_command_run');")
    })()
    database.prepare('INSERT OR IGNORE INTO instance(id, epoch, state_revision, created_at) VALUES (1, ?, 0, ?)')
      .run(id('instance'), now())
    return database
  } catch (error) {
    fail('DATABASE_UNAVAILABLE', 503, 'The database could not be opened.', {
      reason: error instanceof Error ? error.message : String(error)
    })
  }
}
