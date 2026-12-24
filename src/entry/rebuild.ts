import { dirname, resolve } from 'node:path'
import { mkdir, open, unlink } from 'node:fs/promises'
import { openDatabase } from '../store/database.js'
import { readLatestEventLog } from '../store/event-log.js'
import type { Json } from '../core/domain.js'
import { encodeText } from '../store/compression.js'
import { PAYLOAD_COLUMNS, STATE_TABLES } from '../store/schema.js'

const eventLog = argument('--event-log')
const output = argument('--output')
await mkdir(dirname(resolve(output)), { recursive: true })
const latest = await readLatestEventLog(resolve(eventLog))
const state = latest?.state
if (typeof state !== 'object' || state === null || Array.isArray(state)) throw new Error('Event Log has no rebuildable state.')
const stateRecord = state as Readonly<Record<string, Json>>
const beforeCommunity = STATE_TABLES.filter(table => table !== 'community_model_catalogs')
const beforeCatalogs = beforeCommunity.filter(table => table !== 'provider_model_catalogs')
const previousTables = beforeCatalogs.filter(table => table !== 'git_worktrees')
const supportedSnapshots = [STATE_TABLES, beforeCommunity, beforeCatalogs, previousTables, previousTables.filter(table => table !== 'side_questions'),
  previousTables.filter(table => table !== 'side_questions' && table !== 'agent_idle_compactions'),
  previousTables.filter(table => table !== 'side_questions' && table !== 'agent_idle_compactions' && table !== 'project_disabled_skills')]
if (!supportedSnapshots.some(tables => Object.keys(stateRecord).length === tables.length && tables.every(table => Object.hasOwn(stateRecord, table)))) {
  throw new Error('Event Log contains an unsupported database snapshot.')
}
// Exclusive reservation prevents an existing database (including an empty file) from being replaced.
await (await open(output, 'wx', 0o600)).close()
let completed = false
try {
const database = openDatabase(process.cwd(), output)
const tables = STATE_TABLES
database.pragma('foreign_keys = OFF')
const restore = database.transaction(() => {
  for (const table of [...tables].reverse()) database.prepare(`DELETE FROM ${table}`).run()
  for (const table of tables) {
    const rows = Object.hasOwn(stateRecord, table) ? stateRecord[table] : []
    if (!Array.isArray(rows)) throw new Error(`Event Log table ${table} is invalid.`)
    const allowedColumns = new Set((database.prepare(`PRAGMA table_info(${table})`).all() as readonly { readonly name: string }[]).map((entry) => entry.name))
    if (table === 'context_items') allowedColumns.add('rowid')
    const insertCache = new Map<string, ReturnType<typeof database.prepare>>()
    for (const row of rows) {
      if (typeof row !== 'object' || row === null || Array.isArray(row)) throw new Error(`Event Log row ${table} is invalid.`)
      const rowRecord = row as Readonly<Record<string, Json>>
      const columns = Object.keys(rowRecord)
      if (columns.length === 0) throw new Error(`Event Log table ${table} contains an empty row.`)
      if (columns.some((column) => !allowedColumns.has(column))) throw new Error(`Event Log table ${table} contains an unknown column.`)
      const key = columns.join(',')
      let statement = insertCache.get(key)
      if (statement === undefined) {
        statement = database.prepare(`INSERT INTO ${table}(${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`)
        insertCache.set(key, statement)
      }
      statement.run(columns.map((column) => {
        const value = scalar(rowRecord[column])
        if (value === null || !PAYLOAD_COLUMNS[table]?.includes(column)) return value
        if (typeof value !== 'string') throw new Error(`Event Log payload ${table}.${column} must be logical text.`)
        return encodeText(value)
      }))
    }
  }
  if ((database.pragma('foreign_key_check') as readonly unknown[]).length !== 0) throw new Error('Event Log contains invalid database references.')
})
try {
  restore()
  completed = true
} finally {
  database.pragma('foreign_keys = ON')
  database.close()
}
} finally {
  if (!completed) {
    for (const candidate of [output, `${output}-wal`, `${output}-shm`]) {
      await unlink(candidate).catch(() => undefined)
    }
  }
}
process.stdout.write(`rebuilt ${output} at revision ${latest?.revision ?? 0}\n`)

function argument(name: string): string {
  const index = process.argv.indexOf(name)
  const value = process.argv[index + 1]
  if (index < 0 || !value?.trim() || value.startsWith('--')) throw new Error(`${name} is required.`)
  return value
}

function scalar(value: Json | undefined): null | string | number {
  if (value === null || typeof value === 'string' || typeof value === 'number') return value
  throw new Error('Event Log contains a non-scalar database value.')
}
