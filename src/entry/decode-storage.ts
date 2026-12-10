import { open, readFile, unlink } from 'node:fs/promises'
import { LOG_MAGIC, scanCompressedLog } from '../store/compressed-log.js'
import { decompressBytes, MAX_DATABASE_PAYLOAD_BYTES } from '../store/compression.js'
import { OBJECT_MAGIC, scanStoredObject } from '../store/stored-object.js'

const args = process.argv.slice(2)
if (args[0] === '--') args.shift()
const [input, output, extra] = args
if (input === undefined || extra !== undefined) throw new Error('Usage: storage:decode <object.blob|payload.zst|log.zlog> [new-output-file]')
const source = await open(input, 'r')
let framed: boolean
let object: boolean
try {
  const header = Buffer.alloc(LOG_MAGIC.length)
  const read = await source.read(header, 0, header.length, 0)
  framed = read.bytesRead === header.length && header.equals(LOG_MAGIC)
  object = read.bytesRead === header.length && header.equals(OBJECT_MAGIC)
  if (!framed && (await source.stat()).size > MAX_DATABASE_PAYLOAD_BYTES + 1048576) throw new Error('Compressed payload exceeds the decode limit.')
} finally { await source.close() }

const destination = output === undefined ? undefined : await open(output, 'wx', 0o600)
let completed = false
try {
  const write = async (bytes: Buffer): Promise<void> => {
    if (destination !== undefined) await destination.writeFile(bytes)
    else await new Promise<void>((resolve, reject) => {
      process.stdout.write(bytes, error => { if (error) reject(error); else resolve() })
    })
  }
  if (framed) {
    const result = await scanCompressedLog(input, write)
    if (result.incompleteTail) {
      process.stderr.write('Incomplete log tail: only complete frames were decoded.\n')
      process.exitCode = 2
    }
  } else if (object) await scanStoredObject(input, MAX_DATABASE_PAYLOAD_BYTES, write)
  else await write(decompressBytes(await readFile(input), MAX_DATABASE_PAYLOAD_BYTES))
  completed = true
} finally {
  await destination?.close()
  if (!completed && output !== undefined) await unlink(output)
}
