// Persists a stable "native" client identity for this lens-core instance to
// use when authenticating to the Executor service over gRPC (reusing the
// same pairing/device-allowlist model the HTTP API uses for browsers/native
// clients — see apps/server/src/modules/access/client-identity.ts).
//
// Generated once and cached on disk so the identity (and therefore the
// Executor's pairing entry / isVerified approval) survives process restarts.

import { randomBytes } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'

export interface ExecutorClientIdentity {
  readonly mac: string
  readonly hardwareId: string
}

function isValidIdentity(value: unknown): value is ExecutorClientIdentity {
  return typeof value === 'object' && value !== null
    && typeof (value as { mac?: unknown }).mac === 'string'
    && typeof (value as { hardwareId?: unknown }).hardwareId === 'string'
}

export async function loadOrCreateExecutorClientIdentity(path: string): Promise<ExecutorClientIdentity> {
  const resolved = resolve(path)
  try {
    const parsed: unknown = JSON.parse(await readFile(resolved, 'utf8'))
    if (isValidIdentity(parsed)) return parsed
  } catch {
    // Missing or invalid — fall through and generate a fresh identity below.
  }
  const mac = [...randomBytes(6)].map((byte) => byte.toString(16).padStart(2, '0')).join(':')
  const identity: ExecutorClientIdentity = { mac, hardwareId: randomBytes(16).toString('hex') }
  await mkdir(dirname(resolved), { recursive: true })
  await writeFile(resolved, `${JSON.stringify(identity, null, 2)}\n`, 'utf8')
  return identity
}
