import { mkdirSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import Database from 'better-sqlite3'
import { lensError } from '../../../../../packages/contracts/src/index.js'
import {
  encodeSqlParameters,
  type CapturedSqlStatement,
} from './event-log.js'

export type SqliteDatabase = Database.Database

export interface OpenDatabaseOptions {
  readonly captureMutations?: boolean
}

const mutationJournalKey = Symbol('lensMutationJournal')

class MutationJournal {
  #frames: CapturedSqlStatement[][] = []
  #last: readonly CapturedSqlStatement[] | undefined
  #suspended = 0

  begin(): void {
    this.#frames.push([])
  }

  finish(committed: boolean): void {
    const frame = this.#frames.pop()
    if (frame === undefined) return
    if (!committed) return
    const parent = this.#frames[this.#frames.length - 1]
    if (parent !== undefined) parent.push(...frame)
    else this.#last = frame
  }

  record(sql: string, parameters: readonly unknown[]): void {
    if (this.#suspended > 0 || isTransactionControl(sql)) return
    const statement: CapturedSqlStatement = {
      sql,
      parameters: encodeSqlParameters(parameters)
    }
    const frame = this.#frames[this.#frames.length - 1]
    if (frame !== undefined) frame.push(statement)
    else this.#last = [statement]
  }

  takeLast(): readonly CapturedSqlStatement[] {
    const value = this.#last ?? []
    this.#last = undefined
    return value
  }

  suspend<T>(work: () => T): T {
    this.#suspended += 1
    try {
      return work()
    } finally {
      this.#suspended -= 1
    }
  }
}

type InstrumentedDatabase = SqliteDatabase & {
  [mutationJournalKey]?: MutationJournal
}

export function openDatabase(
  installRoot: string,
  databasePath: string,
  options: OpenDatabaseOptions = {}
): SqliteDatabase {
  const absolutePath = resolve(installRoot, databasePath)
  mkdirSync(dirname(absolutePath), { recursive: true })
  const database = new Database(absolutePath)
  try {
    const journalMode = database.pragma('journal_mode = WAL', { simple: true })
    database.pragma('foreign_keys = ON')
    database.pragma('synchronous = NORMAL')
    database.pragma('busy_timeout = 5000')
    database.pragma('temp_store = MEMORY')
    database.function('lens_unicode_lower', { deterministic: true }, (value: string) => value.toLowerCase())
    const foreignKeys = database.pragma('foreign_keys', { simple: true })
    if (String(journalMode).toLowerCase() !== 'wal' || Number(foreignKeys) !== 1) {
      throw new Error('Required SQLite PRAGMA could not be enabled.')
    }
    migrate(database, resolve(installRoot, 'migrations/001-core.sql'))
    assertProjectSchema(database)
    return options.captureMutations === true ? instrumentDatabase(database) : database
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
    readFileSync(resolve(dirname(migrationPath), '009-project-session-hierarchy.sql'), 'utf8')
  )
  applySqlMigrationAtomically(
    database,
    'core',
    10,
    readFileSync(resolve(dirname(migrationPath), '010-control-surface.sql'), 'utf8')
  )
  upgradeLegacyWorkspaceSchema(database, dirname(migrationPath))
  applySqlMigrationAtomically(
    database,
    'core',
    11,
    readFileSync(resolve(dirname(migrationPath), '011-workspaces.sql'), 'utf8')
  )
  applySqlMigrationAtomically(
    database,
    'core',
    12,
    readFileSync(resolve(dirname(migrationPath), '012-project-workspace-integrity.sql'), 'utf8')
  )
  applyCallsMigration(database, dirname(migrationPath))
}

function applyCallsMigration(database: SqliteDatabase, migrationDirectory: string): void {
  const applied = database.prepare(
    'SELECT 1 AS present FROM schema_migrations WHERE owner_id = ? AND version = ?'
  ).get('core', 13) as { readonly present: number } | undefined
  if (applied !== undefined) return
  database.pragma('foreign_keys = OFF')
  database.pragma('legacy_alter_table = ON')
  try {
    applySqlMigrationAtomically(
      database,
      'core',
      13,
      readFileSync(resolve(migrationDirectory, '013-sessionless-direct-calls.sql'), 'utf8')
    )
  } finally {
    database.pragma('legacy_alter_table = OFF')
    database.pragma('foreign_keys = ON')
  }
  const violations = database.pragma('foreign_key_check') as readonly unknown[]
  if (violations.length > 0) {
    throw new Error('Migration 013 left invalid Call foreign keys.')
  }
}

function upgradeLegacyWorkspaceSchema(database: SqliteDatabase, migrationDirectory: string): void {
  const migration = database.prepare(`
    SELECT name FROM schema_migrations WHERE owner_id = 'core' AND version = 9
  `).get() as { readonly name: string } | undefined
  if (migration?.name !== 'workspace-session-hierarchy') return

  database.transaction(() => {
    database.exec(readFileSync(
      resolve(migrationDirectory, '009-workspace-to-project-compat.sql'),
      'utf8'
    ))
  })()
}

function assertProjectSchema(database: SqliteDatabase): void {
  try {
    database.prepare('SELECT project_id FROM projects LIMIT 0').all()
    database.prepare('SELECT project_id FROM tasks LIMIT 0').all()
    database.prepare('SELECT project_id FROM sessions LIMIT 0').all()
    database.prepare('SELECT workspace_id FROM workspaces LIMIT 0').all()
    database.prepare('SELECT workspace_id FROM workspace_paths LIMIT 0').all()
    database.prepare('SELECT workspace_id FROM agents LIMIT 0').all()
    database.prepare('SELECT workspace_id FROM calls LIMIT 0').all()
  } catch (cause) {
    throw new Error('The database does not contain the current Project schema.', { cause })
  }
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

export function takeCapturedMutations(database: SqliteDatabase): readonly CapturedSqlStatement[] {
  return (database as InstrumentedDatabase)[mutationJournalKey]?.takeLast() ?? []
}

export function suspendMutationCapture<T>(database: SqliteDatabase, work: () => T): T {
  const journal = (database as InstrumentedDatabase)[mutationJournalKey]
  return journal === undefined ? work() : journal.suspend(work)
}

function instrumentDatabase(database: SqliteDatabase): SqliteDatabase {
  const journal = new MutationJournal()
  const originalPrepare = database.prepare.bind(database)
  const originalTransaction = database.transaction.bind(database)
  Object.defineProperty(database, mutationJournalKey, { configurable: false, value: journal })
  Object.defineProperty(database, 'prepare', {
    configurable: true,
    value: (sql: string) => wrapStatement(originalPrepare(sql), sql, journal)
  })
  Object.defineProperty(database, 'transaction', {
    configurable: true,
    value: (work: (...args: unknown[]) => unknown) => originalTransaction((...args: unknown[]) => {
      journal.begin()
      try {
        const result = work(...args)
        journal.finish(true)
        return result
      } catch (error) {
        journal.finish(false)
        throw error
      }
    })
  })
  return database
}

function wrapStatement(statement: object, sql: string, journal: MutationJournal): object {
  return new Proxy(statement, {
    get(target, property, receiver) {
      const member: unknown = Reflect.get(target, property, receiver) as unknown
      if (typeof member !== 'function') return member
      const callable = member as (...parameters: unknown[]) => unknown
      if (property === 'run') {
        return (...parameters: unknown[]) => {
          const result = Reflect.apply(callable, target, parameters)
          journal.record(sql, parameters)
          return result
        }
      }
      return (...parameters: unknown[]) => {
        const result = Reflect.apply(callable, target, parameters)
        const proxyReceiver: unknown = receiver as unknown
        return result === target ? proxyReceiver : result
      }
    }
  })
}

function isTransactionControl(sql: string): boolean {
  return /^\s*(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|PRAGMA)\b/i.test(sql)
}
