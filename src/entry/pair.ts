import { parseArgs } from 'node:util'
import { ConfigRuntime } from '../config/runtime.js'
import { PairStore } from '../core/access.js'

const { values } = parseArgs({ options: { client: { type: 'string' }, config: { type: 'string' }, 'strong-trust': { type: 'boolean', default: false } } })
if (!values.client) throw new Error('Supply --client with the identity shown by the client after its first connection.')
const config = new ConfigRuntime(process.cwd(), values.config)
await config.load()
const pair = new PairStore(process.cwd(), config.current.config.pairPath ?? 'config/pair.json', () => {})
await pair.load()
process.stdout.write(`${await pair.issueCredential(values.client, values['strong-trust'])}\n`)
