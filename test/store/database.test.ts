import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { applySqlMigrationAtomically } from '../../apps/server/src/modules/store/database.js'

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
})

function tableExists(database: Database.Database, table: string): boolean {
  return database.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?"
  ).get(table) !== undefined
}
