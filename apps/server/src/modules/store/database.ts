import { mkdirSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import Database from 'better-sqlite3'
import { lensError } from '../../../../../packages/contracts/src/index.js'

export type SqliteDatabase = Database.Database

export function openDatabase(workspaceRoot: string, databasePath: string): SqliteDatabase {
  const absolutePath = resolve(workspaceRoot, databasePath)
  mkdirSync(dirname(absolutePath), { recursive: true })
  const database = new Database(absolutePath)
  try {
    const journalMode = database.pragma('journal_mode = WAL', { simple: true })
    database.pragma('foreign_keys = ON')
    database.pragma('synchronous = NORMAL')
    database.pragma('busy_timeout = 5000')
    database.pragma('temp_store = MEMORY')
    const foreignKeys = database.pragma('foreign_keys', { simple: true })
    if (String(journalMode).toLowerCase() !== 'wal' || Number(foreignKeys) !== 1) {
      throw new Error('Required SQLite PRAGMA could not be enabled.')
    }
    migrate(database, resolve(workspaceRoot, 'migrations/001-core.sql'))
    return database
  } catch (cause) {
    database.close()
    throw lensError('MIGRATION_FAILED', 'The database migration failed.', 503, { cause })
  }
}

function migrate(database: SqliteDatabase, migrationPath: string): void {
  applySqlMigrationAtomically(database, 'core', 1, readFileSync(migrationPath, 'utf8'))
  applySqlMigrationAtomically(
    database,
    'core',
    2,
    readFileSync(resolve(dirname(migrationPath), '002-frontend-api.sql'), 'utf8')
  )
  applySqlMigrationAtomically(
    database,
    'core',
    3,
    readFileSync(resolve(dirname(migrationPath), '003-context-streams.sql'), 'utf8')
  )
  applySqlMigrationAtomically(
    database,
    'core',
    4,
    readFileSync(resolve(dirname(migrationPath), '004-capability-interactions.sql'), 'utf8')
  )
  applySqlMigrationAtomically(
    database,
    'core',
    5,
    readFileSync(resolve(dirname(migrationPath), '005-mcp-mrtr.sql'), 'utf8')
  )
  applySqlMigrationAtomically(
    database,
    'core',
    6,
    readFileSync(resolve(dirname(migrationPath), '006-ptc-parent-call.sql'), 'utf8')
  )
  applySqlMigrationAtomically(
    database,
    'core',
    7,
    readFileSync(resolve(dirname(migrationPath), '007-lifecycle-state-outcome.sql'), 'utf8')
  )
  applySqlMigrationAtomically(
    database,
    'core',
    8,
    readFileSync(resolve(dirname(migrationPath), '008-canonical-lifecycle-authority.sql'), 'utf8')
  )
  applySqlMigrationAtomically(
    database,
    'core',
    9,
    readFileSync(resolve(dirname(migrationPath), '009-workspace-session-hierarchy.sql'), 'utf8')
  )
}

export function applySqlMigrationAtomically(
  database: SqliteDatabase,
  ownerId: string,
  version: number,
  migrationSql: string
): boolean {
  return database.transaction(() => {
    const table = database.prepare(
      "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'"
    ).get() as { readonly present: number } | undefined
    if (table !== undefined) {
      const applied = database.prepare(
        'SELECT 1 AS present FROM schema_migrations WHERE owner_id = ? AND version = ?'
      ).get(ownerId, version) as { readonly present: number } | undefined
      if (applied !== undefined) return false
    }
    database.exec(migrationSql)
    return true
  })()
}
