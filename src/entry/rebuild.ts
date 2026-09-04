import { dirname, resolve } from 'node:path'
import { mkdir } from 'node:fs/promises'
import { openDatabase } from '../store/database.js'
import { readEventLog } from '../store/event-log.js'
import type { Json } from '../core/domain.js'

const eventLog = argument('--event-log')
const output = argument('--output')
await mkdir(dirname(resolve(output)), { recursive: true })
const records = await readEventLog(resolve(eventLog))
const state = records.at(-1)?.state
if (typeof state !== 'object' || state === null || Array.isArray(state)) throw new Error('Event Log has no rebuildable state.')
const stateRecord = state as Readonly<Record<string, Json>>
const database = openDatabase(process.cwd(), output)
const tables = Object.keys(stateRecord)
database.pragma('foreign_keys = OFF')
const restore = database.transaction(() => {
  for (const table of [...tables].reverse()) database.prepare(`DELETE FROM ${table}`).run()
  for (const table of tables) {
    const rows = stateRecord[table]
    if (!Array.isArray(rows)) throw new Error(`Event Log table ${table} is invalid.`)
    for (const row of rows) {
      if (typeof row !== 'object' || row === null || Array.isArray(row)) throw new Error(`Event Log row ${table} is invalid.`)
      const rowRecord = row as Readonly<Record<string, Json>>
      const columns = Object.keys(rowRecord)
      database.prepare(`INSERT INTO ${table}(${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).run(...columns.map((column) => scalar(rowRecord[column])))
    }
  }
})
restore()
database.pragma('foreign_keys = ON')
database.close()
process.stdout.write(`rebuilt ${output} at revision ${records.at(-1)?.revision ?? 0}\n`)

function argument(name: string): string {
  const index = process.argv.indexOf(name)
  const value = process.argv[index + 1]
  if (index < 0 || value === undefined) throw new Error(`${name} is required.`)
  return value
}

function scalar(value: Json | undefined): null | string | number {
  if (value === null || typeof value === 'string' || typeof value === 'number') return value
  throw new Error('Event Log contains a non-scalar database value.')
}
