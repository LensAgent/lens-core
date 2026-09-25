import { readdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { URL } from 'node:url'

const tests = readdirSync(new URL('.', import.meta.url)).filter(name => /^test-.*\.mjs$/u.test(name)).sort()
if (tests.length === 0) throw new Error('No behavior tests found.')
const child = spawnSync(process.execPath, ['--import', 'tsx', '--test', ...tests.map(name => `scripts/${name}`)], { stdio: 'inherit' })
if (child.error) throw child.error
process.exitCode = child.status ?? 1
