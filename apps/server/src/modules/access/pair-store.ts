import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { watch, type FSWatcher } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { lensError } from '../../../../../packages/contracts/src/index.js'
import { digestBytes, digestJson, now, utf8Length } from '../../shared/codec.js'
import { Mutex } from '../../shared/mutex.js'
import type { ClientIdentity } from './client-identity.js'

export interface PairClientRecord {
  readonly client_id: string
  readonly client_kind: 'native' | 'browser'
  readonly mac: string | null
  readonly hardware_id: string | null
  readonly browser_fingerprint: string | null
  readonly isVerified: boolean
  readonly label: string | null
  readonly first_seen_at: string
  readonly last_seen_at: string
}

interface PairDocument {
  readonly clients: readonly PairClientRecord[]
}

const MAX_PAIR_BYTES = 1024 * 1024
const MAX_PAIR_RECORDS = 4096
const MAX_UNKNOWN_BROWSER_RECORDS = 256

export class PairStore {
  readonly #path: string
  readonly #mutex = new Mutex()
  #records = new Map<string, PairClientRecord>()
  #fileDigest = digestBytes('')
  #pairDigest = digestJson([])
  #watcher: FSWatcher | undefined
  #watchTimer: NodeJS.Timeout | undefined
  readonly #listeners = new Set<(change: {
    readonly pairDigest: string
    readonly revokedClientIds: readonly string[]
  }) => void>()

  constructor(path: string) {
    this.#path = resolve(path)
  }

  get pairDigest(): string {
    return this.#pairDigest
  }

  get fileDigest(): string {
    return this.#fileDigest
  }

  async loadInitial(): Promise<void> {
    try {
      await this.reload()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      await mkdir(dirname(this.#path), { recursive: true })
      await writeFile(this.#path, '{\n  "clients": []\n}\n', 'utf8')
      await this.reload()
    }
  }

  async reload(): Promise<void> {
    await this.#mutex.runExclusive(async () => {
      const file = await stat(this.#path)
      if (file.size > MAX_PAIR_BYTES) {
        throw lensError('PAIR_FILE_INVALID', 'The pair file exceeds 1 MiB.', 503)
      }
      const content = await readFile(this.#path, 'utf8')
      const document = parsePairDocument(content)
      this.#replace(document, content)
    })
  }

  async authorize(identity: ClientIdentity): Promise<void> {
    await this.#mutex.runExclusive(async () => {
      const diskContent = await readFile(this.#path, 'utf8')
      if (digestBytes(diskContent) !== this.#fileDigest) {
        this.#replace(parsePairDocument(diskContent), diskContent)
      }
      const current = this.#records.get(identity.clientId)
      if (current?.isVerified === true) return
      if (current === undefined) await this.#appendUnknown(identity)
      throw lensError('CLIENT_UNVERIFIED', 'This client is not verified.', 403, { retryable: true })
    })
  }

  isVerified(clientId: string): boolean {
    return this.#records.get(clientId)?.isVerified === true
  }

  // Marks a previously-seen (but unverified) client as verified in-place and
  // persists the change. Used by the Executor's optional EXECUTOR_AUTO_VERIFY
  // flag so machine-to-machine callers don't need a manual approval step on
  // every rebuild; a no-op if the client is already verified or unknown.
  async approve(clientId: string): Promise<void> {
    await this.#mutex.runExclusive(async () => {
      const diskContent = await readFile(this.#path, 'utf8')
      const document = parsePairDocument(diskContent)
      const index = document.clients.findIndex((record) => record.client_id === clientId)
      if (index === -1 || document.clients[index]?.isVerified === true) return
      const updatedClients = document.clients.map((record, position) =>
        position === index ? { ...record, isVerified: true, last_seen_at: now() } : record
      )
      const updatedDocument: PairDocument = { clients: updatedClients }
      const content = `${JSON.stringify(updatedDocument, null, 2)}\n`
      const temporary = `${this.#path}.${process.pid}.tmp`
      await writeFile(temporary, content, 'utf8')
      await rename(temporary, this.#path)
      this.#replace(updatedDocument, content)
    })
  }

  subscribe(listener: (change: {
    readonly pairDigest: string
    readonly revokedClientIds: readonly string[]
  }) => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  startWatching(onError: (error: unknown) => void): () => void {
    if (this.#watcher !== undefined) return () => this.stopWatching()
    this.#watcher = watch(this.#path, { persistent: false }, () => {
      if (this.#watchTimer !== undefined) clearTimeout(this.#watchTimer)
      this.#watchTimer = setTimeout(() => {
        void this.reload().catch(onError)
      }, 50)
    })
    return () => this.stopWatching()
  }

  stopWatching(): void {
    if (this.#watchTimer !== undefined) clearTimeout(this.#watchTimer)
    this.#watchTimer = undefined
    this.#watcher?.close()
    this.#watcher = undefined
  }

  async #appendUnknown(identity: ClientIdentity): Promise<void> {
    const file = await stat(this.#path)
    if (file.size > MAX_PAIR_BYTES) {
      throw lensError('PAIR_FILE_CAPACITY', 'The pair file is at capacity.', 503)
    }
    const latestContent = await readFile(this.#path, 'utf8')
    const latest = parsePairDocument(latestContent)
    const latestMap = new Map(latest.clients.map((record) => [record.client_id, record]))
    if (latestMap.has(identity.clientId)) {
      this.#replace(latest, latestContent)
      return
    }
    if (latest.clients.length >= MAX_PAIR_RECORDS) {
      throw lensError('PAIR_FILE_CAPACITY', 'The pair file is at capacity.', 503)
    }
    if (identity.clientKind === 'browser'
      && latest.clients.filter((record) => record.client_kind === 'browser' && !record.isVerified).length
        >= MAX_UNKNOWN_BROWSER_RECORDS) {
      // Unknown browser identities are disposable admission records. A full
      // pending bucket must not make an already verified identity unusable.
      return
    }
    const timestamp = now()
    const record: PairClientRecord = identity.clientKind === 'native'
      ? {
          client_id: identity.clientId,
          client_kind: 'native',
          mac: identity.mac,
          hardware_id: identity.hardwareId,
          browser_fingerprint: null,
          isVerified: false,
          label: null,
          first_seen_at: timestamp,
          last_seen_at: timestamp
        }
      : {
          client_id: identity.clientId,
          client_kind: 'browser',
          mac: null,
          hardware_id: null,
          browser_fingerprint: identity.browserFingerprint,
          isVerified: false,
          label: null,
          first_seen_at: timestamp,
          last_seen_at: timestamp
        }
    const document: PairDocument = { clients: [...latest.clients, record] }
    const content = `${JSON.stringify(document, null, 2)}\n`
    if (Buffer.byteLength(content) > MAX_PAIR_BYTES) {
      throw lensError('PAIR_FILE_CAPACITY', 'The pair file is at capacity.', 503)
    }
    const temporary = `${this.#path}.${process.pid}.tmp`
    await writeFile(temporary, content, 'utf8')
    await rename(temporary, this.#path)
    this.#replace(document, content)
  }

  #replace(document: PairDocument, content: string): void {
    const previousVerified = new Set(
      [...this.#records.values()].filter((record) => record.isVerified).map((record) => record.client_id)
    )
    const previousDigest = this.#pairDigest
    this.#records = new Map(document.clients.map((record) => [record.client_id, record]))
    this.#fileDigest = digestBytes(content)
    this.#pairDigest = digestJson(
      document.clients
        .filter((record) => record.isVerified)
        .map((record) => record.client_id)
        .sort()
    )
    if (this.#pairDigest !== previousDigest) {
      const revokedClientIds = [...previousVerified].filter((clientId) => !this.isVerified(clientId))
      for (const listener of this.#listeners) listener({ pairDigest: this.#pairDigest, revokedClientIds })
    }
  }
}

function parsePairDocument(content: string): PairDocument {
  let value: unknown
  try {
    value = JSON.parse(content)
  } catch (cause) {
    throw lensError('PAIR_FILE_INVALID', 'The pair file is invalid JSON.', 503, { cause })
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw lensError('PAIR_FILE_INVALID', 'The pair file is invalid.', 503)
  }
  const root = value as Record<string, unknown>
  if (Object.keys(root).length !== 1 || !Array.isArray(root.clients) || root.clients.length > MAX_PAIR_RECORDS) {
    throw lensError('PAIR_FILE_INVALID', 'The pair file is invalid.', 503)
  }
  const ids = new Set<string>()
  const clients = root.clients.map((raw): PairClientRecord => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw lensError('PAIR_FILE_INVALID', 'A pair record is invalid.', 503)
    }
    const record = raw as Record<string, unknown>
    const required = [
      'client_id', 'client_kind', 'mac', 'hardware_id', 'browser_fingerprint',
      'isVerified', 'label', 'first_seen_at', 'last_seen_at'
    ]
    if (Object.keys(record).length !== required.length || required.some((key) => !(key in record))) {
      throw lensError('PAIR_FILE_INVALID', 'A pair record has invalid fields.', 503)
    }
    const clientId = requireString(record.client_id)
    const kind = record.client_kind
    if ((kind !== 'native' && kind !== 'browser') || ids.has(clientId) || typeof record.isVerified !== 'boolean') {
      throw lensError('PAIR_FILE_INVALID', 'A pair record is invalid.', 503)
    }
    ids.add(clientId)
    const label = record.label === null ? null : requireString(record.label)
    if (label !== null && utf8Length(label) > 256) {
      throw lensError('PAIR_FILE_INVALID', 'A pair label exceeds 256 bytes.', 503)
    }
    const mac = nullableString(record.mac)
    const hardwareId = nullableString(record.hardware_id)
    const fingerprint = nullableString(record.browser_fingerprint)
    if ((kind === 'native' && (mac === null || hardwareId === null || fingerprint !== null))
      || (kind === 'browser' && (mac !== null || hardwareId !== null || fingerprint === null))) {
      throw lensError('PAIR_FILE_INVALID', 'A pair record has inconsistent identity fields.', 503)
    }
    return {
      client_id: clientId,
      client_kind: kind,
      mac,
      hardware_id: hardwareId,
      browser_fingerprint: fingerprint,
      isVerified: record.isVerified,
      label,
      first_seen_at: requireString(record.first_seen_at),
      last_seen_at: requireString(record.last_seen_at)
    }
  })
  return { clients }
}

function requireString(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw lensError('PAIR_FILE_INVALID', 'A pair record string is invalid.', 503)
  }
  return value
}

function nullableString(value: unknown): string | null {
  return value === null ? null : requireString(value)
}
