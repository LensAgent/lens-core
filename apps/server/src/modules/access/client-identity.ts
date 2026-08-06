import { createHash } from 'node:crypto'
import { lensError } from '../../../../../packages/contracts/src/index.js'
import { containsAsciiControl, utf8Length } from '../../shared/codec.js'

export interface NativeClientIdentity {
  readonly clientKind: 'native'
  readonly clientId: string
  readonly mac: string
  readonly hardwareId: string
}

export interface BrowserClientIdentity {
  readonly clientKind: 'browser'
  readonly clientId: string
  readonly browserFingerprint: string
}

export type ClientIdentity = NativeClientIdentity | BrowserClientIdentity

type HeaderValue = string | string[] | undefined

function oneHeader(headers: Readonly<Record<string, HeaderValue>>, name: string): string | undefined {
  const value = headers[name] ?? headers[name.toLowerCase()]
  if (Array.isArray(value)) {
    throw lensError('CLIENT_ID_INVALID', `Header ${name} must appear once.`, 400)
  }
  return value
}

function trimOws(value: string): string {
  return value.replace(/^[\t ]+|[\t ]+$/g, '')
}

function validateOpaqueIdentity(value: string, label: string): string {
  const trimmed = trimOws(value)
  if (trimmed.length === 0 || utf8Length(trimmed) > 1024 || containsAsciiControl(trimmed)) {
    throw lensError('CLIENT_ID_INVALID', `${label} is invalid.`, 400)
  }
  return trimmed
}

export function canonicalizeMac(value: string): string {
  const compact = trimOws(value).replace(/[:-]/g, '').toLowerCase()
  if (!/^[0-9a-f]{12}$/.test(compact)) {
    throw lensError('CLIENT_ID_INVALID', 'The client MAC address is invalid.', 400)
  }
  return compact.match(/.{2}/g)?.join(':') ?? ''
}

function base64Url(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64url')
}

function clientDigest(payload: string): string {
  return `sha256:${createHash('sha256').update(payload, 'utf8').digest('hex')}`
}

export function identifyClient(headers: Readonly<Record<string, HeaderValue>>): ClientIdentity {
  const kind = oneHeader(headers, 'x-lens-client-kind')
  if (kind === undefined) {
    throw lensError('CLIENT_ID_REQUIRED', 'Client identity headers are required.', 401)
  }
  if (kind === 'native') {
    const macValue = oneHeader(headers, 'x-lens-client-mac')
    const hardwareValue = oneHeader(headers, 'x-lens-hardware-id')
    if (macValue === undefined || hardwareValue === undefined) {
      throw lensError('CLIENT_ID_REQUIRED', 'Native client identity headers are required.', 401)
    }
    const mac = canonicalizeMac(macValue)
    const hardwareId = validateOpaqueIdentity(hardwareValue, 'Hardware ID')
    const payload = `lens-client-id-v1\nkind=native\nmac=${mac}\nhardware_id_b64=${base64Url(hardwareId)}`
    return { clientKind: 'native', clientId: clientDigest(payload), mac, hardwareId }
  }
  if (kind === 'browser') {
    const value = oneHeader(headers, 'x-lens-browser-fingerprint')
    if (value === undefined) {
      throw lensError('CLIENT_ID_REQUIRED', 'A browser fingerprint is required.', 401)
    }
    const browserFingerprint = validateOpaqueIdentity(value, 'Browser fingerprint')
    const payload = `lens-client-id-v1\nkind=browser\nbrowser_fingerprint_b64=${base64Url(browserFingerprint)}`
    return { clientKind: 'browser', clientId: clientDigest(payload), browserFingerprint }
  }
  throw lensError('CLIENT_ID_INVALID', 'The client kind is invalid.', 400)
}
