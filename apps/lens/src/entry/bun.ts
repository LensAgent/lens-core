import { launch } from '../launch.js'

const runtime = await launch()
process.stdout.write(`lens-core listening at ${runtime.url}\n`)
