import { resolve } from 'node:path'
import { repairEventLog } from '../store/event-log.js'

function argument(name: string): string {
  const index = process.argv.indexOf(name)
  const value = process.argv[index + 1]
  if (index < 0 || !value?.trim() || value.startsWith('--')) throw new Error(`${name} is required.`)
  return resolve(value)
}

const result = await repairEventLog(argument('--event-log'), argument('--output'))
process.stdout.write(`${JSON.stringify(result)}\n`)
