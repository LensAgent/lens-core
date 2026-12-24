import type { Sqlite } from './database.js'
import { STATE_TABLES } from './schema.js'
import type { StoredSnapshot } from './event-log.js'

export interface CapturedRows {
  readonly format: 'rows-base-v1' | 'rows-delta-v1'
  readonly rows: StoredSnapshot
}

/** TEMP tables and triggers live on the Store connection and roll back with its transaction. */
export class EventLogCapture {
  #physicalUpdate = false

  constructor(readonly database: Sqlite) {
    database.function('mirror_business_update', () => Number(!this.#physicalUpdate))
    database.exec(`CREATE TEMP TABLE mirror_changes (name TEXT, rid INTEGER, PRIMARY KEY(name, rid)) WITHOUT ROWID;
      INSERT INTO mirror_changes VALUES ('', 0);`)
    for (const table of STATE_TABLES) {
      const remember = (row: 'old' | 'new') => `INSERT INTO mirror_changes VALUES ('${table}', ${row}.rowid) ON CONFLICT DO NOTHING;`
      database.exec(`CREATE TEMP TRIGGER mirror_insert_${table} AFTER INSERT ON main.${table} BEGIN ${remember('new')} END;
        CREATE TEMP TRIGGER mirror_delete_${table} AFTER DELETE ON main.${table} BEGIN ${remember('old')} END;
        CREATE TEMP TRIGGER mirror_update_${table} AFTER UPDATE ON main.${table} WHEN mirror_business_update() BEGIN ${remember('old')} ${remember('new')} END;`)
    }
  }

  physicalUpdate<T>(update: () => T): T {
    this.#physicalUpdate = true
    try { return update() } finally { this.#physicalUpdate = false }
  }

  clear(): void {
    this.database.exec('DELETE FROM mirror_changes')
  }

  capture(): CapturedRows {
    const changed = new Set((this.database.prepare('SELECT DISTINCT name FROM mirror_changes').all() as { name: string }[]).map(row => row.name))
    const base = changed.has('')
    const rows: Record<string, Readonly<Record<string, unknown>>[]> = {}
    for (const table of STATE_TABLES) {
      if (base) {
        rows[table] = this.database.prepare(`SELECT rowid AS _mirror_id, * FROM ${table} ORDER BY rowid`).all() as Record<string, unknown>[]
      } else if (changed.has(table)) {
        const records = this.database.prepare(`SELECT c.rid AS _mirror_id, t.rowid AS _present, t.* FROM mirror_changes c
          LEFT JOIN ${table} t ON t.rowid = c.rid WHERE c.name = ? ORDER BY c.rid`).all(table) as Record<string, unknown>[]
        rows[table] = records.map(({ _present, ...row }) => _present === null ? { _mirror_id: row._mirror_id } : row)
      }
    }
    this.database.exec('DELETE FROM mirror_changes')
    return { format: base ? 'rows-base-v1' : 'rows-delta-v1', rows }
  }
}
