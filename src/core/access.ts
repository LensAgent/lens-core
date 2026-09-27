import { createHash, randomUUID } from 'node:crypto'
import { watch, type FSWatcher } from 'node:fs'
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, resolve } from 'node:path'
import { digest, now } from './codec.js'
import { fail, type TrustedIngress } from './domain.js'
import { qualifiesForAutoApproval } from './access-policy.js'

type Headers = Readonly<Record<string, string | string[] | undefined>>

interface Identity {
  readonly clientId: string
  readonly kind: 'native' | 'browser'
  readonly mac: string | null
  readonly hardwareId: string | null
  readonly browserFingerprint: string | null
}

interface PairRecord {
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

export class PairStore {
  readonly path: string
  #records = new Map<string, PairRecord>()
  #digest = digest([])
  #metadataRevision = 0
  #watcher: FSWatcher | undefined
  #writeTail: Promise<void> = Promise.resolve()

  constructor(root: string, path: string, readonly onRevoked: (clientId: string) => void) {
    this.path = resolve(root, path)
  }

  get metadataRevision(): number {
    return this.#metadataRevision
  }

  get pairDigest(): string {
    return this.#digest
  }

  async load(): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true })
    try {
      await stat(this.path)
    } catch {
      await writeFile(this.path, '{\n  "clients": []\n}\n', { encoding: 'utf8', flag: 'wx' }).catch(() => undefined)
    }
    await this.reload()
  }

  start(onError?: (error: Error) => void): void {
    this.#watcher = watch(dirname(this.path), (_event, filename) => {
      if (filename !== null && filename !== basename(this.path)) return
      this.#writeTail = this.#writeTail.then(() => this.reload()).catch((error: unknown) => {
        this.#metadataRevision += 1
        onError?.(error instanceof Error ? error : new Error(String(error)))
      })
    })
  }

  close(): void {
    this.#watcher?.close()
    this.#watcher = undefined
  }

  identify(headers: Headers): Identity {
    const kind = header(headers, 'x-lens-client-kind')
    if (kind === 'native') {
      const mac = normalizeMac(header(headers, 'x-lens-client-mac'))
      const hardwareId = identityText(header(headers, 'x-lens-hardware-id'))
      return identity('native', mac, hardwareId, null)
    }
    if (kind === 'browser') {
      return identity('browser', null, null, identityText(header(headers, 'x-lens-browser-fingerprint')))
    }
    fail('CLIENT_ID_INVALID', 400, 'X-Lens-Client-Kind must be native or browser.')
  }

  /**
   * Decides whether a caller may proceed, approving a local component on first contact.
   *
   * `peerAddress` is the raw socket address. A forwarded header cannot be used for this: it is supplied by the
   * caller, so locality derived from one would be locality anyone could claim.
   *
   * A client already recorded unverified stays refused. Approval is a decision a person made, and revoking one
   * must not be undone by the next request.
   */
  async authorize(
    headers: Headers,
    transport: 'http' | 'https',
    correlationId: string,
    peerAddress?: string
  ): Promise<TrustedIngress> {
    const client = this.identify(headers)
    const record = this.#records.get(client.clientId)
    if (record === undefined && qualifiesForAutoApproval(client.kind, peerAddress, headers)) {
      await this.#appendUnknown(client, true)
      return { source: 'user', clientId: client.clientId, transport, correlationId }
    }
    if (record?.isVerified !== true) {
      if (record === undefined) await this.#appendUnknown(client, false)
      fail('CLIENT_UNVERIFIED', 403, 'The client has not been verified.', { client_id: client.clientId })
    }
    return { source: 'user', clientId: client.clientId, transport, correlationId }
  }

  async reload(): Promise<void> {
    const next = await readPairFile(this.path)
    const previous = this.#records
    this.#records = new Map(next.map((entry) => [entry.client_id, entry]))
    this.#digest = digest(next.filter((entry) => entry.isVerified).map((entry) => entry.client_id).sort())
    this.#metadataRevision += 1
    for (const [clientId, record] of previous) {
      if (record.isVerified && this.#records.get(clientId)?.isVerified !== true) this.onRevoked(clientId)
    }
  }

  #appendUnknown(identityValue: Identity, verified: boolean): Promise<void> {
    const write = this.#writeTail.then(async () => {
      const records = await readPairFile(this.path)
      if (records.some((entry) => entry.client_id === identityValue.clientId)) {
        await this.reload()
        return
      }
      if (records.length >= 4096) fail('PAIR_FILE_CAPACITY', 503, 'The pair file reached its client limit.')
      const timestamp = now()
      records.push({
        client_id: identityValue.clientId,
        client_kind: identityValue.kind,
        mac: identityValue.mac,
        hardware_id: identityValue.hardwareId,
        browser_fingerprint: identityValue.browserFingerprint,
        isVerified: verified,
        // Records how it came to be approved, so a person reviewing the file can tell it from their own decision.
        label: verified ? 'Approved automatically: local native client' : null,
        first_seen_at: timestamp,
        last_seen_at: timestamp
      })
      const source = `${JSON.stringify({ clients: records }, null, 2)}\n`
      if (Buffer.byteLength(source) > 1_048_576) fail('PAIR_FILE_CAPACITY', 503, 'The pair file reached its size limit.')
      const temporary = `${this.path}.${process.pid}.${randomUUID()}.tmp`
      await writeFile(temporary, source, 'utf8')
      await rename(temporary, this.path)
      await this.reload()
    })
    this.#writeTail = write.catch(() => undefined)
    return write
  }
}

async function readPairFile(path: string): Promise<PairRecord[]> {
  let document: unknown
  try {
    const source = await readFile(path, 'utf8')
    if (Buffer.byteLength(source) > 1_048_576) fail('PAIR_FILE_CAPACITY', 503, 'The pair file reached its size limit.')
    document = JSON.parse(source)
  } catch (error) {
    if (error instanceof Error && error.name === 'LensError') throw error
    fail('PAIR_FILE_INVALID', 503, 'The pair file could not be loaded.')
  }
  if (typeof document !== 'object' || document === null || Array.isArray(document)) fail('PAIR_FILE_INVALID', 503, 'The pair file is invalid.')
  const clients = (document as Readonly<Record<string, unknown>>).clients
  if (!Array.isArray(clients) || clients.length > 4096) fail('PAIR_FILE_INVALID', 503, 'The pair file is invalid.')
  return clients.map(pairRecord)
}

function pairRecord(value: unknown): PairRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail('PAIR_FILE_INVALID', 503, 'A pair record is invalid.')
  const row = value as Readonly<Record<string, unknown>>
  const kind = row.client_kind
  if (kind !== 'native' && kind !== 'browser') fail('PAIR_FILE_INVALID', 503, 'A pair client kind is invalid.')
  const label = row.label === null ? null : string(row.label, 'label', 256)
  return {
    client_id: string(row.client_id, 'client_id'),
    client_kind: kind,
    mac: nullableString(row.mac),
    hardware_id: nullableString(row.hardware_id),
    browser_fingerprint: nullableString(row.browser_fingerprint),
    isVerified: row.isVerified === true,
    label,
    first_seen_at: string(row.first_seen_at, 'first_seen_at'),
    last_seen_at: string(row.last_seen_at, 'last_seen_at')
  }
}

function identity(kind: Identity['kind'], mac: string | null, hardwareId: string | null, fingerprint: string | null): Identity {
  const payload = kind === 'native'
    ? `lens-client-id-v1\nkind=native\nmac=${mac ?? ''}\nhardware_id_b64=${base64(hardwareId ?? '')}`
    : `lens-client-id-v1\nkind=browser\nbrowser_fingerprint_b64=${base64(fingerprint ?? '')}`
  return {
    clientId: `sha256:${createHash('sha256').update(payload).digest('hex')}`,
    kind,
    mac,
    hardwareId,
    browserFingerprint: fingerprint
  }
}

function header(headers: Headers, name: string): string {
  const raw = headers[name]
  const value = Array.isArray(raw) ? raw[0] : raw
  if (typeof value !== 'string' || value.length === 0) fail('CLIENT_ID_INVALID', 400, `${name} is required.`)
  return value
}

function normalizeMac(value: string): string {
  const compact = value.trim().toLowerCase().replaceAll('-', '').replaceAll(':', '')
  if (!/^[0-9a-f]{12}$/.test(compact)) fail('CLIENT_ID_INVALID', 400, 'The client MAC address is invalid.')
  return compact.match(/.{2}/g)?.join(':') ?? ''
}

function identityText(value: string): string {
  const trimmed = value.replace(/^[ \t]+|[ \t]+$/g, '')
  if (trimmed.length === 0 || Buffer.byteLength(trimmed) > 1024 || hasControl(trimmed)) {
    fail('CLIENT_ID_INVALID', 400, 'The client identity is invalid.')
  }
  return trimmed
}

function hasControl(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code <= 31 || code === 127) return true
  }
  return false
}

function base64(value: string): string {
  return Buffer.from(value).toString('base64url')
}

function nullableString(value: unknown): string | null {
  return value === null ? null : string(value, 'pair field')
}

function string(value: unknown, field: string, maximum = 4096): string {
  if (typeof value !== 'string' || value.length === 0 || Buffer.byteLength(value) > maximum) fail('PAIR_FILE_INVALID', 503, `${field} is invalid.`)
  return value
}
