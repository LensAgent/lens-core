import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Component identity as the Launcher design defines it: component kind, independent software
 * version and the integer protocol versions this build speaks.
 *
 * `package.json` is the single source. The Launcher rereads installed metadata offline after an
 * Update and before a Start, so the values cannot live only in a running Server's response, and
 * a second hand-maintained copy in source would be free to disagree with the published version.
 *
 * The two protocol versions are independent integers compared by strict equality against the
 * adjacent component; they are not SemVer and carry no range or negotiation semantics.
 * `runtime_contract_digest` is unrelated and is not a protocol version.
 */
export interface ComponentIdentity {
  readonly component: string
  readonly softwareVersion: string
  readonly protocols: Readonly<Record<string, number>>
  readonly protocolDigests: Readonly<Record<string, string>>
}

// Anchored to this module's own URL rather than `cwd`, for the same reason as the bundled
// `executor.proto` path: the process `cwd` is the component's app root, which is not the
// directory the package was installed into.
const manifestPath = resolve(dirname(fileURLToPath(import.meta.url)), '../../package.json')
// Capture the contract this process starts with, not a later replacement on disk.
const protocolDigests = { 'core-executor-rpc': createHash('sha256')
  .update(readFileSync(resolve(dirname(manifestPath), 'proto/executor.proto'), 'utf8').replace(/\r\n/gu, '\n')).digest('hex') }

let cached: ComponentIdentity | undefined

/** Reads the installed package metadata once per process. */
export function componentIdentity(): ComponentIdentity {
  cached ??= readManifest()
  return cached
}

function readManifest(): ComponentIdentity {
  let document: unknown
  try {
    document = JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown
  } catch (error) {
    throw new Error(`Package metadata at ${manifestPath} could not be read: ${message(error)}`)
  }
  const manifest = object(document, 'package.json')
  const lens = object(manifest.lens, 'package.json "lens"')
  return {
    component: string(lens.component, 'package.json "lens.component"'),
    softwareVersion: string(manifest.version, 'package.json "version"'),
    protocols: protocols(lens.protocols),
    protocolDigests
  }
}

function protocols(value: unknown): Readonly<Record<string, number>> {
  const entries = object(value, 'package.json "lens.protocols"')
  const result: Record<string, number> = {}
  for (const [name, version] of Object.entries(entries)) {
    if (typeof version !== 'number' || !Number.isInteger(version)) {
      throw new Error(`Protocol version "${name}" in ${manifestPath} must be an integer.`)
    }
    result[name] = version
  }
  return result
}

function object(value: unknown, field: string): Readonly<Record<string, unknown>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${field} in ${manifestPath} must be an object.`)
  }
  return value as Readonly<Record<string, unknown>>
}

function string(value: unknown, field: string): string {
  if (typeof value !== 'string' || value === '') throw new Error(`${field} in ${manifestPath} must be a non-empty string.`)
  return value
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
