import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { watch, type FSWatcher } from 'node:fs'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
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
  readonly strongTrust: boolean
  readonly credentialHash: string | null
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

  start(onError?: (error: Error) => void, onReload?: () => void): void {
    this.#watcher = watch(dirname(this.path), (_event, filename) => {
      if (filename !== null && filename !== basename(this.path)) return
      this.#writeTail = this.#writeTail.then(async () => { await this.reload(); onReload?.() }).catch((error: unknown) => {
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
   * Decides whether a caller may proceed.
   *
   * A component running on this machine is admitted without anyone pairing it by hand. Judged on three things,
   * each doing work: the connection arrives on loopback, the caller identifies itself as native, and nothing
   * relayed the request. What the pair file can defend is the reasoning -- a local process running as this user
   * could read the same files and run the same tools directly, so refusing it protects nothing, while a caller
   * from another machine and a browser still require a person.
   *
   * A browser is excluded however local it is, because a page can reach 127.0.0.1 and a fingerprint is whatever
   * the other end claims. Relayed requests are excluded because Facet proxies browser traffic from loopback, so
   * without that condition Facet would lend its locality to every caller behind it.
   *
   * `strongTrust` is deliberately not granted this way. Raw configuration holds Provider credentials, and
   * reaching it still requires a credential somebody issued on purpose, so the exemption buys ordinary API
   * access and nothing more.
   *
   * `peerAddress` must be the raw socket address. A forwarded header is supplied by the caller, so locality
   * derived from one would be locality anyone could claim.
   */
  async authorize(
    headers: Headers,
    transport: 'http' | 'https',
    correlationId: string,
    registerUnknown = true,
    peerAddress?: string
  ): Promise<TrustedIngress> {
    await this.reload()
    const client = this.identify(headers)
    // Evaluated per request, never stored. A record admitted locally must not let the same client in later from
    // a browser, or through a proxy, without a credential.
    const local = qualifiesForAutoApproval(client.kind, peerAddress, headers)
    let record = this.#records.get(client.clientId)
    if (record === undefined && local && registerUnknown) {
      await this.#appendUnknown(client, true)
      record = this.#records.get(client.clientId)
    }
    if (record?.isVerified !== true) {
      if (record === undefined && registerUnknown) await this.#appendUnknown(client, false)
      fail('CLIENT_UNVERIFIED', 403, 'The client has not been verified.', { client_id: client.clientId })
    }
    const authorization = headers.authorization
    const token = typeof authorization === 'string' && authorization.startsWith('Bearer ') ? authorization.slice(7) : ''
    const credentialValid = record.credentialHash !== null
      && /^[A-Za-z0-9_-]{43}$/.test(token)
      && timingSafeEqual(Buffer.from(record.credentialHash, 'hex'), Buffer.from(tokenHash(token), 'hex'))
    if (!credentialValid && !local) {
      fail('CLIENT_CREDENTIAL_INVALID', 401, 'A valid Pair credential is required.')
    }
    return {
      source: 'user',
      clientId: client.clientId,
      transport,
      correlationId,
      // Strong trust follows the credential, not the network. A client granted it keeps it only while presenting
      // the credential it was granted with.
      strongTrust: record.strongTrust && credentialValid
    }
  }

  async requireStrong(headers: Headers): Promise<void> {
    // Called inside the write queue too; never enqueue registration behind that same write.
    const ingress = await this.authorize(headers, 'http', 'configuration', false)
    if (!ingress.strongTrust) fail('STRONG_TRUST_REQUIRED', 403, 'This operation requires a strongly trusted client.')
  }

  async document(): Promise<{ content: string; file_digest: string }> {
    const content = await readFile(this.path, 'utf8')
    return { content, file_digest: tokenHash(content) }
  }

  replace(source: string, expectedDigest: string, headers: Headers): Promise<void> {
    const operation = this.#writeTail.then(async () => {
      const check = async (): Promise<void> => {
        await this.requireStrong(headers)
        const current = await this.document()
        if (current.file_digest !== expectedDigest) fail('CONFIG_CONFLICT', 409, 'The pair file changed.')
      }
      await check()
      parsePair(source)
      await this.#save(source, check)
    })
    this.#writeTail = operation.catch(() => undefined)
    return operation
  }

  /** Local administration only: the credential is returned once, never stored in plaintext. */
  issueCredential(clientId: string, strongTrust: boolean): Promise<string> {
    const operation = this.#writeTail.then(async () => {
      const records = await readPairFile(this.path)
      const index = records.findIndex(record => record.client_id === clientId)
      const current = records[index]
      if (current === undefined) fail('CLIENT_NOT_FOUND', 404, 'Connect the client first to register its identity.')
      const token = randomBytes(32).toString('base64url')
      records[index] = { ...current, isVerified: true, strongTrust, credentialHash: tokenHash(token) }
      await this.#save(`${JSON.stringify({ clients: records }, null, 2)}\n`)
      return token
    })
    this.#writeTail = operation.then(() => undefined, () => undefined)
    return operation
  }

  async #save(source: string, beforeCommit?: () => Promise<void>): Promise<void> {
    const temporary = `${this.path}.${process.pid}.${randomUUID()}.tmp`
    try {
      await writeFile(temporary, source, { encoding: 'utf8', mode: 0o600 })
      await beforeCommit?.()
      await rename(temporary, this.path)
      await this.reload()
    } finally { await rm(temporary, { force: true }) }
  }

  async reload(): Promise<void> {
    let next: PairRecord[]
    try { next = await readPairFile(this.path) } catch (error) {
      for (const clientId of this.#records.keys()) this.onRevoked(clientId)
      this.#records.clear()
      this.#digest = ''
      throw error
    }
    const nextDigest = tokenHash(JSON.stringify(next))
    if (nextDigest === this.#digest) return
    const previous = this.#records
    this.#records = new Map(next.map((entry) => [entry.client_id, entry]))
    this.#digest = nextDigest
    this.#metadataRevision += 1
    for (const [clientId, record] of previous) {
      const current = this.#records.get(clientId)
      if (record.isVerified && (current?.isVerified !== true || current.credentialHash !== record.credentialHash || current.strongTrust !== record.strongTrust)) this.onRevoked(clientId)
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
        // Never strongly trusted and never given a credential by this path: an automatic approval grants
        // ordinary API access, and anything more stays a deliberate act.
        strongTrust: false,
        credentialHash: null,
        label: verified ? 'Approved automatically: local native client' : null,
        first_seen_at: timestamp,
        last_seen_at: timestamp
      })
      const source = `${JSON.stringify({ clients: records }, null, 2)}\n`
      if (Buffer.byteLength(source) > 1_048_576) fail('PAIR_FILE_CAPACITY', 503, 'The pair file reached its size limit.')
      const temporary = `${this.path}.${process.pid}.${randomUUID()}.tmp`
      await writeFile(temporary, source, { encoding: 'utf8', mode: 0o600 })
      await rename(temporary, this.path)
      await this.reload()
    })
    this.#writeTail = write.catch(() => undefined)
    return write
  }
}

async function readPairFile(path: string): Promise<PairRecord[]> {
  let source: string
  try { source = await readFile(path, 'utf8') } catch { fail('PAIR_FILE_INVALID', 503, 'The pair file could not be loaded.') }
  return parsePair(source)
}

function parsePair(source: string): PairRecord[] {
  if (Buffer.byteLength(source) > 1_048_576) fail('PAIR_FILE_CAPACITY', 503, 'The pair file reached its size limit.')
  let document: unknown
  try { document = JSON.parse(source) } catch { fail('PAIR_FILE_INVALID', 400, 'The pair file is not valid JSON.') }
  if (typeof document !== 'object' || document === null || Array.isArray(document)) fail('PAIR_FILE_INVALID', 400, 'The pair file is invalid.')
  const clients = (document as Readonly<Record<string, unknown>>).clients
  if (!Array.isArray(clients) || clients.length > 4096) fail('PAIR_FILE_INVALID', 400, 'The pair file is invalid.')
  const records = clients.map(pairRecord)
  if (new Set(records.map(record => record.client_id)).size !== records.length) fail('PAIR_FILE_INVALID', 400, 'Duplicate client identities.')
  return records
}

function tokenHash(value: string): string { return createHash('sha256').update(value).digest('hex') }

function pairRecord(value: unknown): PairRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail('PAIR_FILE_INVALID', 503, 'A pair record is invalid.')
  const row = value as Readonly<Record<string, unknown>>
  if (row.strongTrust !== undefined && typeof row.strongTrust !== 'boolean') fail('PAIR_FILE_INVALID', 400, 'strongTrust must be a boolean.')
  if (row.credentialHash !== undefined && row.credentialHash !== null && (typeof row.credentialHash !== 'string' || !/^[a-f0-9]{64}$/.test(row.credentialHash))) fail('PAIR_FILE_INVALID', 400, 'Invalid credential digest.')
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
    strongTrust: row.strongTrust === true,
    credentialHash: typeof row.credentialHash === 'string' ? row.credentialHash : null,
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
