import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { realpathSync, watch, type FSWatcher } from 'node:fs'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, resolve } from 'node:path'
import { ACCESS_PERMISSIONS, authorityAllows, intersectProjects, type AccessPermission, type RunAuthority } from '../contracts/authorization.js'
import { digest, now } from './codec.js'
import { fail, type TrustedIngress } from './domain.js'
import { withPairFileLock, writePairFile } from './pair-file.js'

export type AccessHeaders = Readonly<Record<string, string | string[] | undefined>>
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
  readonly state: 'pending' | 'active' | 'revoked'
  readonly isVerified: boolean
  readonly strongTrust: boolean
  readonly credentialHash: string | null
  readonly request_id: string | null
  readonly request_expires_at: string | null
  readonly auto_approve: boolean
  readonly auth_epoch: number
  readonly policy_revision: number
  readonly permissions: readonly AccessPermission[]
  readonly project_ids: readonly string[]
  readonly label: string | null
  readonly first_seen_at: string
  readonly last_seen_at: string
}
interface PairDocument { readonly schema_version: 2; readonly revision: number; readonly clients: readonly PairRecord[] }
interface Candidate { readonly identity: Identity; readonly requestId: string; readonly hash: string; readonly expiresAt: number; readonly local: boolean; readonly previousHash: string | null; readonly authEpoch: number }
export interface PairStatus {
  readonly client_id: string
  readonly status: 'unpaired' | 'confirm_required' | 'pending' | 'active' | 'revoked' | 'recovery_required'
  readonly request_id: string | null
  readonly expires_at: string | null
  readonly auth_epoch: number
  readonly policy_revision: number
  readonly permissions: readonly AccessPermission[]
  readonly project_ids: readonly string[]
}

const CANDIDATE_LIFETIME = 10 * 60_000
const MAX_PENDING_REQUESTS = 64
const MAX_REMOTE_PENDING_REQUESTS = 32
const MAX_PAIR_BYTES = 1_048_576
const MAX_PAIR_CLIENTS = 4096
const OPERATOR_PERMISSIONS: readonly AccessPermission[] = ['project.read', 'project.write', 'run.start', 'run.cancel', 'file.read', 'file.write', 'process.execute', 'network.use']

export class PairStore {
  readonly path: string
  readonly cookieName: string
  #records = new Map<string, PairRecord>()
  #scopeVersions = new Map<string, number>()
  #candidates = new Map<string, Candidate>()
  #digest = digest([])
  #rawDigest = ''
  #metadataRevision = 0
  #available = false
  #watcher: FSWatcher | undefined
  #poll: ReturnType<typeof setInterval> | undefined
  #writeTail: Promise<void> = Promise.resolve()
  #reloadTail: Promise<void> = Promise.resolve()
  #closed = false

  constructor(root: string, path: string, readonly onRevoked: (clientId: string) => void) {
    this.path = resolve(root, path)
    this.cookieName = `lens-pair-${tokenHash(this.path).slice(0, 16)}`
  }
  get metadataRevision(): number { return this.#metadataRevision }
  get pairDigest(): string { return this.#digest }
  policyRevision(clientId: string): number { return this.#scopeVersions.get(clientId) ?? 0 }

  async load(): Promise<void> {
    this.#closed = false
    await mkdir(dirname(this.path), { recursive: true })
    try { await stat(this.path) } catch (error) {
      if (code(error) !== 'ENOENT') throw error
      await writeFile(this.path, serialize({ schema_version: 2, revision: 0, clients: [] }), { encoding: 'utf8', flag: 'wx', mode: 0o600 }).catch((failure: unknown) => {
        if (code(failure) !== 'EEXIST') throw failure
      })
    }
    await this.reload()
  }

  start(onError?: (error: Error) => void, onReload?: () => void): void {
    this.#watcher?.close()
    if (this.#poll !== undefined) clearInterval(this.#poll)
    this.#closed = false
    const triggerReload = (): void => {
      if (this.#closed) return
      void this.reload().then(() => { if (!this.#closed) onReload?.() }, (error: unknown) => {
        if (!this.#closed) onError?.(error instanceof Error ? error : new Error(String(error)))
      })
    }
    const watcher = watch(realpathSync(dirname(this.path)), (_event, filename) => {
      if (filename === null || filename === basename(this.path)) triggerReload()
    })
    watcher.on('error', (error) => {
      onError?.(error instanceof Error ? error : new Error(String(error)))
    })
    this.#watcher = watcher
    this.#poll = setInterval(triggerReload, 1000)
    this.#poll.unref()
  }

  close(): Promise<void> {
    this.#closed = true
    this.#watcher?.close()
    if (this.#poll !== undefined) clearInterval(this.#poll)
    this.#watcher = undefined
    this.#poll = undefined
    this.#candidates.clear()
    return Promise.all([this.#writeTail, this.#reloadTail]).then(() => undefined)
  }

  identify(headers: AccessHeaders): Identity {
    const kind = requiredHeader(headers, 'x-lens-client-kind')
    if (kind === 'native') return identity('native', normalizeMac(requiredHeader(headers, 'x-lens-client-mac')), identityText(requiredHeader(headers, 'x-lens-hardware-id')), null)
    if (kind === 'browser') return identity('browser', null, null, identityText(requiredHeader(headers, 'x-lens-browser-fingerprint')))
    fail('CLIENT_ID_INVALID', 400, 'X-Lens-Client-Kind must be native or browser.')
  }

  /** Ordinary authentication uses a complete memory snapshot, never locality or a disk read. */
  authorize(headers: AccessHeaders, transport: 'http' | 'https', correlationId: string): Promise<TrustedIngress> {
    return Promise.resolve().then(() => {
      this.#requireAvailable()
      const client = this.identify(headers)
      const record = this.#records.get(client.clientId)
      if (record?.state === 'revoked') fail('CLIENT_REVOKED', 403, 'This client was revoked. Restore it through local pairing management.')
      if (record?.state !== 'active' || !record.isVerified) fail('CLIENT_UNVERIFIED', 403, 'Complete pairing before using Lens.', { client_id: client.clientId })
      if (!this.#matches(record, headers)) fail('CLIENT_CREDENTIAL_INVALID', 401, 'The paired credential is missing or invalid. Use local recovery if it was lost.')
      const authorization = authority(record)
      return { source: 'user', clientId: client.clientId, transport, correlationId, strongTrust: authorization.permissions.includes('config.write'), authorization }
    })
  }

  validateAuthority(initial: RunAuthority, permission: AccessPermission, projectId?: string): RunAuthority {
    this.#requireAvailable()
    const current = this.#records.get(initial.clientId)
    if (current?.state !== 'active' || !current.isVerified || current.credentialHash === null || current.auth_epoch !== initial.authEpoch) {
      fail('AUTHORIZATION_REVOKED', 403, 'The originating client no longer has an active authorization.')
    }
    const effective: RunAuthority = {
      clientId: initial.clientId, authEpoch: initial.authEpoch, policyRevision: current.policy_revision,
      permissions: initial.permissions.filter(value => current.permissions.includes(value)), projectIds: intersectProjects(initial.projectIds, current.project_ids)
    }
    if (!authorityAllows(effective, permission, projectId)) fail('PERMISSION_DENIED', 403, 'The client is not allowed to perform this operation.', { permission })
    return effective
  }

  async requireStrong(headers: AccessHeaders, permission: AccessPermission | readonly AccessPermission[] = 'config.write'): Promise<void> {
    await this.reload()
    const ingress = await this.authorize(headers, 'http', 'configuration')
    if (ingress.authorization === undefined) fail('TRUSTED_INGRESS_REQUIRED', 500, 'Trusted authorization is missing.')
    const required: readonly AccessPermission[] = typeof permission === 'string' ? [permission] : permission
    for (const item of required) this.validateAuthority(ingress.authorization, item)
  }

  startPair(headers: AccessHeaders, local: boolean): { readonly status: PairStatus; readonly credential: string | null } {
    this.#requireAvailable()
    const client = this.identify(headers)
    const existingStatus = this.status(headers)
    if (existingStatus.status === 'active' || existingStatus.status === 'pending' || existingStatus.status === 'confirm_required') return { status: existingStatus, credential: null }
    if (existingStatus.status === 'revoked') fail('CLIENT_REVOKED', 403, 'This client must be restored through local pairing management.')
    if (existingStatus.status === 'recovery_required') fail('PAIR_RECOVERY_REQUIRED', 409, 'This identity is already paired. Restore it locally before creating a replacement credential.')
    const timestamp = Date.now()
    for (const [hash, candidate] of this.#candidates) if (candidate.expiresAt <= timestamp) this.#candidates.delete(hash)
    const maxCandidates = local ? 1024 : 512
    if (this.#candidates.size >= maxCandidates) fail('PAIR_CAPACITY', 429, 'Too many pairing requests. Retry after pending requests expire.')
    let clientCount = 0
    for (const candidate of this.#candidates.values()) if (candidate.identity.clientId === client.clientId) clientCount++
    if (clientCount >= 4) fail('PAIR_RATE_LIMITED', 429, 'A pairing request for this client is already in progress.')
    const credential = randomBytes(32).toString('base64url')
    const candidate: Candidate = {
      identity: client, requestId: randomUUID(), hash: tokenHash(credential), expiresAt: timestamp + CANDIDATE_LIFETIME,
      local, previousHash: this.#records.get(client.clientId)?.credentialHash ?? null, authEpoch: this.#records.get(client.clientId)?.auth_epoch ?? 1
    }
    this.#candidates.set(candidate.hash, candidate)
    return { status: statusOf(client.clientId, 'confirm_required', undefined, candidate), credential }
  }

  confirmPair(headers: AccessHeaders, requestId: string, defaultProjectId: string): Promise<PairStatus> {
    const client = this.identify(headers)
    const hash = tokenHash(this.credential(headers))
    const candidate = this.#candidates.get(hash)
    return this.#write(document => {
      const current = document.clients.find(row => row.client_id === client.clientId)
      if (current?.request_id === requestId && hashEqual(current.credentialHash, hash)) {
        if (current.state === 'revoked') fail('CLIENT_REVOKED', 403, 'The pairing request was revoked.')
        return { document, result: statusOf(client.clientId, current.state, current) }
      }
      if (candidate === undefined || candidate.identity.clientId !== client.clientId || candidate.requestId !== requestId || candidate.expiresAt <= Date.now()) {
        fail('PAIR_REQUEST_EXPIRED', 409, 'The pairing request expired. Start pairing again.')
      }
      if (candidate.authEpoch !== (current?.auth_epoch ?? 1)) fail('PAIR_REQUEST_EXPIRED', 409, 'The pairing identity changed. Start a new pairing request.')
      if (current?.state === 'revoked') fail('CLIENT_REVOKED', 403, 'The client was revoked.')
      const replacesExpired = current !== undefined && isExpiredPending(current) && hashEqual(current.credentialHash, candidate.previousHash)
      if (current?.state === 'active' || (current?.credentialHash !== null && current?.credentialHash !== undefined && !replacesExpired)) {
        fail('PAIR_RECOVERY_REQUIRED', 409, 'This identity already has a paired credential.')
      }
      const firstLocal = candidate.local && document.clients.length === 0
      const permissions = current?.permissions ?? (firstLocal ? [...ACCESS_PERMISSIONS] : candidate.local ? OPERATOR_PERMISSIONS : ['project.read'] as const)
      const projects = current?.project_ids ?? (firstLocal ? ['*'] : [defaultProjectId])
      const timestamp = now()
      const next: PairRecord = {
        client_id: client.clientId, client_kind: client.kind, mac: client.mac, hardware_id: client.hardwareId, browser_fingerprint: client.browserFingerprint,
        state: 'pending', isVerified: false, strongTrust: false, credentialHash: hash,
        request_id: requestId, request_expires_at: new Date(candidate.expiresAt).toISOString(), auto_approve: candidate.local,
        auth_epoch: current?.auth_epoch ?? 1, policy_revision: current?.policy_revision ?? 1,
        permissions, project_ids: projects, label: current?.label ?? null, first_seen_at: current?.first_seen_at ?? timestamp, last_seen_at: timestamp
      }
      const nowMs = Date.now()
      const clients = document.clients.filter(row => row.client_id !== client.clientId &&
        !(row.state === 'pending' && row.request_expires_at !== null && Date.parse(row.request_expires_at) <= nowMs
          && row.auth_epoch === 1 && row.policy_revision === 1 && row.label === null))
      const activePending = clients.filter(row => row.state === 'pending' && row.request_expires_at !== null && Date.parse(row.request_expires_at) > nowMs)
      if (activePending.length >= MAX_PENDING_REQUESTS || (!candidate.local && activePending.filter(row => !row.auto_approve).length >= MAX_REMOTE_PENDING_REQUESTS)) {
        fail('PAIR_CAPACITY', 429, 'Too many pending pairing requests.')
      }
      clients.push(next)
      return { document: { ...document, revision: document.revision + 1, clients }, result: statusOf(client.clientId, 'pending', next) }
    }).then(result => { this.#candidates.delete(hash); return result })
  }

  status(headers: AccessHeaders): PairStatus {
    this.#requireAvailable()
    const client = this.identify(headers)
    const current = this.#records.get(client.clientId)
    if (current?.state === 'revoked') return statusOf(client.clientId, 'revoked', current)
    if (current !== undefined && this.#matches(current, headers)) {
      if (isExpiredPending(current)) return statusOf(client.clientId, 'unpaired')
      return statusOf(client.clientId, current.state, current)
    }
    const candidate = this.#candidates.get(tokenHash(this.credential(headers)))
    if (candidate?.identity.clientId === client.clientId && candidate.expiresAt > Date.now()) return statusOf(client.clientId, 'confirm_required', current, candidate)
    if (current !== undefined && isExpiredPending(current)) return statusOf(client.clientId, 'unpaired')
    if (current?.state === 'active' || (current?.credentialHash !== null && current?.credentialHash !== undefined)) return statusOf(client.clientId, 'recovery_required')
    return statusOf(client.clientId, 'unpaired')
  }

  credential(headers: AccessHeaders): string {
    const authorization = valueHeader(headers, 'authorization')
    if (authorization?.startsWith('Bearer ')) return authorization.slice(7)
    for (const part of (valueHeader(headers, 'cookie') ?? '').split(';')) {
      const at = part.indexOf('=')
      if (at > 0 && part.slice(0, at).trim() === this.cookieName) return part.slice(at + 1).trim()
    }
    return ''
  }

  cookie(credential: string, secure: boolean): string {
    return `${this.cookieName}=${credential}; Path=/api/v1; Max-Age=${credential.length === 0 ? 0 : 31_536_000}; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`
  }

  async document(): Promise<{ content: string; file_digest: string }> {
    const content = await readFile(this.path, 'utf8')
    return { content, file_digest: tokenHash(content) }
  }

  replace(source: string, expectedDigest: string, headers: AccessHeaders): Promise<void> {
    return this.#write(async current => {
      await this.requireStrong(headers, 'pair.manage')
      if ((await this.document()).file_digest !== expectedDigest) fail('CONFIG_CONFLICT', 409, 'The pair file changed.')
      const proposed = parsePair(source)
      const previousById = new Map(current.clients.map(entry => [entry.client_id, entry]))
      const proposedIds = new Set<string>()
      const clients = proposed.clients.map(row => {
        proposedIds.add(row.client_id)
        const previous = previousById.get(row.client_id)
        if (previous === undefined) return row
        const identityChanged = (row.state !== 'active' && previous.state === 'active')
          || (previous.state === 'revoked' && row.state === 'active')
          || !hashEqual(row.credentialHash, previous.credentialHash)
        const changed = identityChanged
          || row.state !== previous.state
          || !sameStringSet(row.permissions, previous.permissions)
          || !sameStringSet(row.project_ids, previous.project_ids)
        return {
          ...row,
          auth_epoch: Math.max(row.auth_epoch, previous.auth_epoch + (identityChanged ? 1 : 0)),
          policy_revision: Math.max(row.policy_revision, previous.policy_revision + (changed ? 1 : 0))
        }
      })
      for (const previous of current.clients) {
        if (!proposedIds.has(previous.client_id)) {
          clients.push({
            ...previous, state: 'revoked', isVerified: false, auto_approve: false,
            auth_epoch: previous.auth_epoch + 1, policy_revision: previous.policy_revision + 1
          })
        }
      }
      return {
        document: { schema_version: 2, revision: current.revision + 1, clients },
        result: undefined,
        beforeCommit: () => this.requireStrong(headers, 'pair.manage')
      }
    })
  }

  /** Explicit local recovery command; routine pairing does not expose plaintext through Launcher. */
  issueCredential(clientId: string, strongTrust: boolean, projectIds?: readonly string[]): Promise<string> {
    return this.#write(document => {
      const current = document.clients.find(record => record.client_id === clientId)
      if (current === undefined) fail('CLIENT_NOT_FOUND', 404, 'Connect the client first to register its identity.')
      const token = randomBytes(32).toString('base64url')
      const next: PairRecord = {
        ...current, state: 'active', isVerified: true, strongTrust, credentialHash: tokenHash(token),
        permissions: strongTrust ? [...ACCESS_PERMISSIONS] : ['project.read'], project_ids: projectIds ?? current.project_ids,
        auth_epoch: current.auth_epoch + 1, policy_revision: current.policy_revision + 1, auto_approve: false
      }
      return { document: { ...document, revision: document.revision + 1, clients: document.clients.map(record => record.client_id === clientId ? next : record) }, result: token }
    })
  }

  reload(): Promise<void> {
    const operation = this.#reloadTail.then(() => this.#reloadLocked())
    this.#reloadTail = operation.then(() => undefined, () => undefined)
    return operation
  }

  async #reloadLocked(): Promise<void> {
    const isClosed = (): boolean => this.#closed
    if (isClosed()) return
    let source: string
    let document: PairDocument
    try {
      source = await readFile(this.path, 'utf8')
      if (isClosed()) return
      const rawHash = tokenHash(source)
      if (rawHash === this.#rawDigest && this.#available) return
      document = parsePair(source)
      this.#rawDigest = rawHash
    } catch (error) {
      if (isClosed()) return
      const previous = this.#records
      this.#records = new Map()
      this.#available = false
      this.#digest = ''
      this.#rawDigest = ''
      this.#metadataRevision += 1
      for (const [clientId, row] of previous) {
        this.#scopeVersions.set(clientId, Math.max(row.policy_revision, this.#scopeVersions.get(clientId) ?? 0) + 1)
        if (row.state === 'active') this.onRevoked(clientId)
      }
      throw error
    }
    const nextDigest = tokenHash(JSON.stringify(document))
    this.#available = true
    if (nextDigest === this.#digest) return
    const previous = this.#records
    this.#records = new Map(document.clients.map(row => {
      const old = previous.get(row.client_id)
      const changed = old !== undefined && (
        old.state !== row.state
        || !hashEqual(old.credentialHash, row.credentialHash)
        || old.auth_epoch !== row.auth_epoch
        || !sameStringSet(old.permissions, row.permissions)
        || !sameStringSet(old.project_ids, row.project_ids)
      )
      const version = Math.max(row.policy_revision, (this.#scopeVersions.get(row.client_id) ?? 0) + (changed ? 1 : 0))
      this.#scopeVersions.set(row.client_id, version)
      return [row.client_id, { ...row, policy_revision: version }]
    }))
    this.#digest = nextDigest
    this.#metadataRevision += 1
    for (const [clientId, row] of previous) {
      const current = this.#records.get(clientId)
      if (current === undefined) this.#scopeVersions.set(clientId, Math.max(row.policy_revision, this.#scopeVersions.get(clientId) ?? 0) + 1)
      if (row.state === 'active' && (
        current?.state !== 'active'
        || !hashEqual(current.credentialHash, row.credentialHash)
        || current.auth_epoch !== row.auth_epoch
        || current.policy_revision !== row.policy_revision
        || !sameStringSet(current.permissions, row.permissions)
        || !sameStringSet(current.project_ids, row.project_ids)
      )) {
        this.onRevoked(clientId)
      }
    }
  }

  #matches(record: PairRecord, headers: AccessHeaders): boolean {
    const credential = this.credential(headers)
    return record.credentialHash !== null && /^[A-Za-z0-9_-]{43}$/.test(credential)
      && hashEqual(record.credentialHash, tokenHash(credential))
  }

  #requireAvailable(): void { if (!this.#available) fail('AUTHORIZATION_UNAVAILABLE', 503, 'The pairing authorization state is unavailable.') }

  #write<T>(operation: (document: PairDocument) => { readonly document: PairDocument; readonly result: T; readonly beforeCommit?: () => Promise<void> } | Promise<{ readonly document: PairDocument; readonly result: T; readonly beforeCommit?: () => Promise<void> }>): Promise<T> {
    const write = this.#writeTail.then(() => withPairFileLock(this.path, async () => {
      const source = await readFile(this.path, 'utf8')
      const current = parsePair(source)
      const next = await operation(current)
      if (next.document !== current) {
        const serialized = serialize(next.document)
        if (next.document.clients.length > MAX_PAIR_CLIENTS || Buffer.byteLength(serialized) > MAX_PAIR_BYTES) {
          fail('PAIR_CAPACITY', 409, 'The update exceeds pairing storage capacity.')
        }
        await writePairFile(this.path, serialized, async () => {
          await next.beforeCommit?.()
          if (await readFile(this.path, 'utf8') !== source) fail('CONFIG_CONFLICT', 409, 'The pairing file changed during the update.')
        })
      }
      await this.reload()
      return next.result
    }))
    this.#writeTail = write.then(() => undefined, () => undefined)
    return write
  }
}

function isExpiredPending(record: PairRecord): boolean {
  return record.state === 'pending' && record.request_expires_at !== null && Date.parse(record.request_expires_at) <= Date.now()
}

function hashEqual(left: string | null, right: string | null): boolean {
  if (left === null || right === null) return left === right
  if (left.length !== 64 || right.length !== 64) return false
  return timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'))
}

function sameStringSet(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false
  const set = new Set(left)
  for (const item of right) if (!set.has(item)) return false
  return true
}

function authority(record: PairRecord): RunAuthority {
  return { clientId: record.client_id, authEpoch: record.auth_epoch, policyRevision: record.policy_revision, permissions: record.permissions, projectIds: record.project_ids }
}

function statusOf(clientId: string, status: PairStatus['status'], record?: PairRecord, candidate?: Candidate): PairStatus {
  return {
    client_id: clientId, status, request_id: candidate?.requestId ?? record?.request_id ?? null,
    expires_at: candidate === undefined ? record?.request_expires_at ?? null : new Date(candidate.expiresAt).toISOString(),
    auth_epoch: record?.auth_epoch ?? 0, policy_revision: record?.policy_revision ?? 0,
    permissions: status === 'active' ? record?.permissions ?? [] : [], project_ids: status === 'active' ? record?.project_ids ?? [] : []
  }
}

function parsePair(source: string): PairDocument {
  if (Buffer.byteLength(source) > MAX_PAIR_BYTES) fail('PAIR_FILE_CAPACITY', 503, 'The pair file reached its size limit.')
  let value: unknown
  try { value = JSON.parse(source) } catch { fail('PAIR_FILE_INVALID', 503, 'The pair file is not valid JSON.') }
  if (!isRecord(value) || !Array.isArray(value.clients) || value.clients.length > MAX_PAIR_CLIENTS) fail('PAIR_FILE_INVALID', 503, 'The pair file is invalid.')
  if (value.schema_version !== 2) fail('PAIR_FILE_INVALID', 503, 'The pair file version is unsupported.')
  const clients = value.clients.map(pairRecord)
  if (new Set(clients.map(record => record.client_id)).size !== clients.length) fail('PAIR_FILE_INVALID', 503, 'Duplicate client identities.')
  return { schema_version: 2, revision: natural(value.revision), clients }
}

function pairRecord(value: unknown): PairRecord {
  if (!isRecord(value)) fail('PAIR_FILE_INVALID', 503, 'A pair record is invalid.')
  const row = value
  const kind = row.client_kind
  if (kind !== 'native' && kind !== 'browser') fail('PAIR_FILE_INVALID', 503, 'A pair client kind is invalid.')
  if (row.strongTrust !== undefined && typeof row.strongTrust !== 'boolean') fail('PAIR_FILE_INVALID', 503, 'strongTrust must be a boolean.')
  if (row.credentialHash !== undefined && row.credentialHash !== null && (typeof row.credentialHash !== 'string' || !/^[a-f0-9]{64}$/.test(row.credentialHash))) fail('PAIR_FILE_INVALID', 503, 'Invalid credential digest.')
  const state = row.state
  if (state !== 'pending' && state !== 'active' && state !== 'revoked') fail('PAIR_FILE_INVALID', 503, 'Invalid pair state.')
  if ((state === 'active') !== (row.isVerified === true)) fail('PAIR_FILE_INVALID', 503, 'Pair state and approval flag disagree.')
  const permissions = row.permissions
  if (!Array.isArray(permissions) || permissions.some(permission => !ACCESS_PERMISSIONS.includes(permission as AccessPermission)) || new Set(permissions).size !== permissions.length) fail('PAIR_FILE_INVALID', 503, 'Invalid permission set.')
  const projects = row.project_ids
  if (!Array.isArray(projects) || projects.some(project => typeof project !== 'string' || project.length === 0) || new Set(projects).size !== projects.length || (projects.includes('*') && projects.length > 1)) fail('PAIR_FILE_INVALID', 503, 'Invalid project scope.')
  const expiry = nullableString(row.request_expires_at)
  if (expiry !== null && !Number.isFinite(Date.parse(expiry))) fail('PAIR_FILE_INVALID', 503, 'Invalid pairing expiry.')
  return {
    client_id: string(row.client_id, 'client_id'), client_kind: kind, mac: nullableString(row.mac), hardware_id: nullableString(row.hardware_id), browser_fingerprint: nullableString(row.browser_fingerprint),
    state, isVerified: state === 'active', strongTrust: row.strongTrust === true, credentialHash: typeof row.credentialHash === 'string' ? row.credentialHash : null,
    request_id: nullableString(row.request_id), request_expires_at: expiry, auto_approve: row.auto_approve === true,
    auth_epoch: natural(row.auth_epoch), policy_revision: natural(row.policy_revision), permissions: permissions as AccessPermission[], project_ids: projects as string[],
    label: nullableString(row.label), first_seen_at: string(row.first_seen_at, 'first_seen_at'), last_seen_at: string(row.last_seen_at, 'last_seen_at')
  }
}
function serialize(document: PairDocument): string { return `${JSON.stringify(document, null, 2)}\n` }
function tokenHash(value: string): string { return createHash('sha256').update(value).digest('hex') }
function natural(value: unknown): number { if (!Number.isSafeInteger(value) || (value as number) < 0) fail('PAIR_FILE_INVALID', 503, 'Invalid authorization revision.'); return value as number }
function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value) }
function code(error: unknown): unknown { return isRecord(error) ? error.code : undefined }
function nullableString(value: unknown): string | null { return value === null || value === undefined ? null : string(value, 'pair field') }
function string(value: unknown, field: string, maximum = 4096): string {
  if (typeof value !== 'string' || value.length === 0 || Buffer.byteLength(value) > maximum) fail('PAIR_FILE_INVALID', 503, `${field} is invalid.`)
  return value
}
function valueHeader(headers: AccessHeaders, name: string): string | undefined {
  const raw = headers[name]
  return typeof raw === 'string' ? raw : undefined
}
function requiredHeader(headers: AccessHeaders, name: string): string {
  const value = valueHeader(headers, name)
  if (value === undefined || value.length === 0) fail('CLIENT_ID_INVALID', 400, `${name} is required.`)
  return value
}
function normalizeMac(value: string): string {
  const compact = value.trim().toLowerCase().replaceAll('-', '').replaceAll(':', '')
  if (!/^[0-9a-f]{12}$/.test(compact)) fail('CLIENT_ID_INVALID', 400, 'The client MAC address is invalid.')
  return compact.match(/.{2}/g)?.join(':') ?? ''
}
function identityText(value: string): string {
  const trimmed = value.replace(/^[ \t]+|[ \t]+$/g, '')
  if (trimmed.length === 0 || Buffer.byteLength(trimmed) > 1024) fail('CLIENT_ID_INVALID', 400, 'The client identity is invalid.')
  for (let index = 0; index < trimmed.length; index++) if (trimmed.charCodeAt(index) <= 31 || trimmed.charCodeAt(index) === 127) fail('CLIENT_ID_INVALID', 400, 'The client identity is invalid.')
  return trimmed
}
function identity(kind: Identity['kind'], mac: string | null, hardwareId: string | null, fingerprint: string | null): Identity {
  const payload = kind === 'native' ? `lens-client-id-v1\nkind=native\nmac=${mac ?? ''}\nhardware_id_b64=${Buffer.from(hardwareId ?? '').toString('base64url')}` : `lens-client-id-v1\nkind=browser\nbrowser_fingerprint_b64=${Buffer.from(fingerprint ?? '').toString('base64url')}`
  return { clientId: `sha256:${tokenHash(payload)}`, kind, mac, hardwareId, browserFingerprint: fingerprint }
}
