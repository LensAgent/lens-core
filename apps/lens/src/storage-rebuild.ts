import { existsSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import { openDatabase } from '../../server/src/modules/store/database.js'
import { SqliteEventLog, replaySqliteEventLog } from '../../server/src/modules/store/event-log.js'

interface RebuildArguments {
  readonly installRoot: string
  readonly eventLog: string
  readonly output: string
  readonly force: boolean
}

const DEFAULT_EVENT_LOG = 'data/lens.events.jsonl'

async function main(): Promise<void> {
  const parsed = parseArguments(process.argv.slice(2))
  if (parsed === null) {
    printUsage()
    return
  }
  const installRoot = resolve(parsed.installRoot)
  const eventLogPath = resolve(installRoot, parsed.eventLog)
  const outputPath = resolve(installRoot, parsed.output)
  if (eventLogPath === outputPath) throw new Error('The Event Log and rebuilt database must use different paths.')
  if (existsSync(outputPath)) {
    if (!parsed.force) {
      throw new Error(`The rebuilt database already exists: ${outputPath}. Use --force to replace it.`)
    }
    await removeDatabaseFiles(outputPath)
  }
  const records = new SqliteEventLog({ path: eventLogPath }).read()
  if (records.length === 0) throw new Error('The Event Log has no complete transaction records.')

  const database = openDatabase(installRoot, outputPath)
  try {
    const applied = replaySqliteEventLog(database, records)
    const stateRevision = database.prepare(
      'SELECT state_revision FROM instance_state WHERE singleton_id = 1'
    ).pluck().get() as number
    const foreignKeyErrors = database.prepare('PRAGMA foreign_key_check').all()
    const quickCheck = database.prepare('PRAGMA quick_check').pluck().get() as string
    if (foreignKeyErrors.length !== 0 || quickCheck !== 'ok') {
      throw new Error('The rebuilt SQLite projection failed integrity checks.')
    }
    const lastStateRevision = [...records].reverse().find((record) => record.state_revision !== null)?.state_revision ?? null
    if (lastStateRevision !== null && String(stateRevision) !== lastStateRevision) {
      throw new Error('The rebuilt SQLite state_revision does not match the Event Log.')
    }
    console.log(JSON.stringify({
      event_log: eventLogPath,
      output: outputPath,
      records: records.length,
      applied,
      state_revision: String(stateRevision),
      foreign_key_errors: foreignKeyErrors.length,
      quick_check: quickCheck
    }))
  } finally {
    database.close()
  }
}

function parseArguments(argv: readonly string[]): RebuildArguments | null {
  if (argv.includes('--help') || argv.includes('-h')) return null
  let installRoot = process.cwd()
  let eventLog = DEFAULT_EVENT_LOG
  let output: string | undefined
  let force = false
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--force') {
      force = true
      continue
    }
    if (argument === undefined || !argument.startsWith('--')) throw new Error(`Unknown argument: ${argument ?? ''}`)
    const equals = argument.indexOf('=')
    const name = equals === -1 ? argument : argument.slice(0, equals)
    const value = equals === -1 ? argv[++index] : argument.slice(equals + 1)
    if (value === undefined || value.length === 0) throw new Error(`Missing value for ${name}.`)
    if (name === '--install-root' || name === '--project-root') installRoot = value
    else if (name === '--event-log') eventLog = value
    else if (name === '--output') output = value
    else throw new Error(`Unknown argument: ${name}`)
  }
  if (output === undefined) throw new Error('The --output argument is required.')
  return { installRoot, eventLog, output, force }
}

async function removeDatabaseFiles(path: string): Promise<void> {
  await rm(path, { force: true })
  await rm(`${path}-wal`, { force: true })
  await rm(`${path}-shm`, { force: true })
}

function printUsage(): void {
  console.log('Usage: pnpm run storage:rebuild -- --output <path> [--event-log <path>] [--install-root <path>] [--force]')
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
