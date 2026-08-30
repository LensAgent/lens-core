import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { parse } from 'jsonc-parser'
import { fail, type Json } from './domain.js'

export interface Config {
  readonly listen: { readonly host: string; readonly port: number }
  readonly database: { readonly path: string }
  readonly pairPath: string
}

export async function loadConfig(root: string, path: string): Promise<Config> {
  let document: unknown
  try {
    document = parse(await readFile(resolve(root, path), 'utf8'))
  } catch {
    fail('CONFIG_INVALID', 503, 'The configuration file could not be loaded.')
  }
  const value = object(document, 'configuration')
  const listen = object(value.listen, 'listen')
  const database = object(value.database, 'database')
  const host = string(listen.host, 'listen.host')
  const port = number(listen.port, 'listen.port')
  if (!Number.isInteger(port) || port < 1 || port > 65535) fail('CONFIG_INVALID', 503, 'listen.port is invalid.')
  return {
    listen: { host, port },
    database: { path: string(database.path, 'database.path') },
    pairPath: typeof value.pairPath === 'string' ? value.pairPath : 'config/pair.json'
  }
}

function object(value: unknown, field: string): Readonly<Record<string, unknown>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail('CONFIG_INVALID', 503, `${field} is invalid.`)
  return value as Readonly<Record<string, unknown>>
}

function string(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) fail('CONFIG_INVALID', 503, `${field} is invalid.`)
  return value
}

function number(value: unknown, field: string): number {
  if (typeof value !== 'number') fail('CONFIG_INVALID', 503, `${field} is invalid.`)
  return value
}

export function jsonValue(value: unknown): Json {
  if (value === null || typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(jsonValue)
  if (typeof value === 'object') {
    const result: Record<string, Json> = {}
    for (const [key, entry] of Object.entries(value)) result[key] = jsonValue(entry)
    return result
  }
  fail('INVALID_INPUT', 400, 'The request contains a non-JSON value.')
}
