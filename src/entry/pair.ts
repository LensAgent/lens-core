import { parseArgs } from 'node:util'
import { ConfigRuntime } from '../config/runtime.js'
import { PairStore } from '../core/access.js'

const args = process.argv.slice(2)
if (args[0] === '--') args.shift()
const { values } = parseArgs({ args, options: { client: { type: 'string' }, config: { type: 'string' },
  'strong-trust': { type: 'boolean', default: false }, 'project-ids': { type: 'string' } } })
if (!values.client) throw new Error('Supply --client with the identity shown by the client after its first connection.')
function projectScope(source: string): string[] {
  const value: unknown = JSON.parse(source)
  if (!Array.isArray(value) || !value.every((id): id is string => typeof id === 'string' && id.trim().length > 0)
    || new Set(value).size !== value.length || (value.includes('*') && value.length > 1)) {
    throw new Error('Supply --project-ids as a JSON array of distinct project IDs, [] or ["*"].')
  }
  return value
}
const projectIds = values['project-ids'] === undefined ? undefined : projectScope(values['project-ids'])
const config = new ConfigRuntime(process.cwd(), values.config)
await config.load()
const pair = new PairStore(process.cwd(), config.current.config.pairPath ?? 'config/pair.json', () => {})
await pair.load()
process.stdout.write(`${await pair.issueCredential(values.client, values['strong-trust'], projectIds)}\n`)
