import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import Database from 'better-sqlite3'
import { id, now } from '../core/codec.js'
import { fail } from '../core/domain.js'
import { schema } from './schema.js'

export type Sqlite = Database.Database

export function openDatabase(root: string, file: string): Sqlite {
  const path = resolve(root, file)
  mkdirSync(dirname(path), { recursive: true })
  try {
    const database = new Database(path)
    database.exec(schema)
    database.prepare('INSERT OR IGNORE INTO instance(id, epoch, state_revision, created_at) VALUES (1, ?, 0, ?)')
      .run(id('instance'), now())
    return database
  } catch (error) {
    fail('DATABASE_UNAVAILABLE', 503, 'The database could not be opened.', {
      reason: error instanceof Error ? error.message : String(error)
    })
  }
}
