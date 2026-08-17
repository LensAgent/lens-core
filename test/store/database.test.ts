import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { applySqlMigrationAtomically, openDatabase } from '../../apps/server/src/modules/store/database.js'

describe('SQLite migration application', () => {
  it('rolls back DDL, DML, and the version row together and can retry the same version', () => {
    const database = new Database(':memory:')
    try {
      database.exec(`
        CREATE TABLE baseline (id INTEGER PRIMARY KEY, value TEXT NOT NULL) STRICT;
        INSERT INTO baseline(id, value) VALUES (1, 'before');
      `)

      expect(() => applySqlMigrationAtomically(database, 'core', 2, `
        CREATE TABLE schema_migrations (
          owner_id TEXT NOT NULL,
          version INTEGER NOT NULL,
          name TEXT NOT NULL,
          applied_at TEXT NOT NULL,
          PRIMARY KEY (owner_id, version)
        ) STRICT;
        UPDATE baseline SET value = 'during' WHERE id = 1;
        CREATE TABLE added (id INTEGER PRIMARY KEY) STRICT;
        INSERT INTO missing_table(id) VALUES (1);
        INSERT INTO schema_migrations(owner_id, version, name, applied_at)
        VALUES ('core', 2, 'retryable', '1970-01-01T00:00:00.000Z');
      `)).toThrow()

      expect(database.prepare('SELECT value FROM baseline WHERE id = 1').pluck().get()).toBe('before')
      expect(tableExists(database, 'added')).toBe(false)
      expect(tableExists(database, 'schema_migrations')).toBe(false)

      const validMigration = `
        CREATE TABLE schema_migrations (
          owner_id TEXT NOT NULL,
          version INTEGER NOT NULL,
          name TEXT NOT NULL,
          applied_at TEXT NOT NULL,
          PRIMARY KEY (owner_id, version)
        ) STRICT;
        UPDATE baseline SET value = 'after' WHERE id = 1;
        CREATE TABLE added (id INTEGER PRIMARY KEY) STRICT;
        INSERT INTO schema_migrations(owner_id, version, name, applied_at)
        VALUES ('core', 2, 'retryable', '1970-01-01T00:00:00.000Z');
      `
      expect(applySqlMigrationAtomically(database, 'core', 2, validMigration)).toBe(true)
      expect(applySqlMigrationAtomically(database, 'core', 2, validMigration)).toBe(false)
      expect(database.prepare('SELECT value FROM baseline WHERE id = 1').pluck().get()).toBe('after')
      expect(tableExists(database, 'added')).toBe(true)
    } finally {
      database.close()
    }
  })

  it('upgrades an existing version 1 database to the frontend API ledger exactly once', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'lens-migration-'))
    const databasePath = join(directory, 'lens.db')
    try {
      const versionOne = new Database(databasePath)
      versionOne.exec(await readFile(resolve('migrations/001-core.sql'), 'utf8'))
      versionOne.prepare('INSERT INTO tasks(task_id, title, created_at, updated_at) VALUES (?, ?, ?, ?)')
        .run('task:preserved', 'Preserved', '1970-01-01T00:00:00.000Z', '1970-01-01T00:00:00.000Z')
      versionOne.close()

      const upgraded = openDatabase(resolve('.'), databasePath)
      expect(tableExists(upgraded, 'frontend_ingress_requests')).toBe(true)
      expect(upgraded.prepare('SELECT title FROM tasks WHERE task_id = ?').pluck().get('task:preserved'))
        .toBe('Preserved')
      expect(upgraded.prepare(
        "SELECT count(*) FROM schema_migrations WHERE owner_id = 'core' AND version = 2"
      ).pluck().get()).toBe(1)
      expect(columnNames(upgraded, 'model_attempts')).toEqual(expect.arrayContaining([
        'work_context_revision',
        'work_context_digest',
        'request_context_frame_digest',
        'token_estimate_json'
      ]))
      expect(columnNames(upgraded, 'projection_decisions')).toEqual(expect.arrayContaining([
        'full_context_revision',
        'full_context_high_water',
        'work_context_source_digest',
        'request_context_frame_digest',
        'estimator_id',
        'estimator_version'
      ]))
      expect(upgraded.prepare(
        "SELECT count(*) FROM schema_migrations WHERE owner_id = 'core' AND version = 3"
      ).pluck().get()).toBe(1)
      upgraded.close()

      const reopened = openDatabase(resolve('.'), databasePath)
      expect(reopened.prepare(
        "SELECT count(*) FROM schema_migrations WHERE owner_id = 'core' AND version = 2"
      ).pluck().get()).toBe(1)
      expect(reopened.prepare(
        "SELECT count(*) FROM schema_migrations WHERE owner_id = 'core' AND version = 3"
      ).pluck().get()).toBe(1)
      reopened.close()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
})

function tableExists(database: Database.Database, table: string): boolean {
  return database.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?"
  ).get(table) !== undefined
}

function columnNames(database: Database.Database, table: string): readonly string[] {
  return (database.prepare(`PRAGMA table_info(${table})`).all() as Readonly<Record<string, unknown>>[])
    .map((row) => String(row.name))
}
