/**
 * Who may be approved without a person deciding.
 *
 * Separate from the store that applies it so the rule can be read and tested on its own. It governs access to
 * Sessions, Providers and every file Capability Core exposes, which is not a decision to leave implicit in the
 * middle of a request handler.
 */

import { isIP } from 'node:net'

/**
 * Whether a socket address is on this machine.
 *
 * Must be given the raw socket address. A forwarded header is supplied by the caller, so deriving locality from
 * one would let anyone claim it.
 */
export function loopbackAddress(address: string | undefined): boolean {
  if (address === undefined) return false
  const normalized = (address.startsWith('::ffff:') ? address.slice('::ffff:'.length) : address).toLowerCase()
  if (normalized === '::1') return true
  const octets = normalized.split('.')
  if (octets.length !== 4) return false
  if (!octets.every((octet) => /^(?:0|[1-9]\d{0,2})$/u.test(octet) && Number(octet) <= 255)) return false
  return octets[0] === '127'
}

/** Headers that mean something forwarded this request rather than originating it. */
const RELAY_HEADERS = ['x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-forwarded-port', 'forwarded', 'via'] as const

function hasControl(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code <= 31 || code === 127) return true
  }
  return false
}

function validHostHeader(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && !/[\s,/@\\?#]/u.test(value) && !hasControl(value)
}

export function isRelayed(headers: Readonly<Record<string, unknown>>): boolean {
  return RELAY_HEADERS.some((name) => {
    const value = headers[name]
    if (typeof value === 'string') return value.trim() !== ''
    return Array.isArray(value) && value.length > 0
  })
}

/** Only the local Facet relay may describe another local client for enrollment. */
export function localPairingRequest(peerAddress: string | undefined, headers: Readonly<Record<string, unknown>>): boolean {
  if (!loopbackAddress(peerAddress)) return false
  if (!isRelayed(headers)) return true
  const xff = typeof headers['x-forwarded-for'] === 'string' ? headers['x-forwarded-for'].trim() : ''
  return loopbackAddress(xff)
    && validHostHeader(headers['x-forwarded-host'])
    && (headers['x-forwarded-proto'] === 'http' || headers['x-forwarded-proto'] === 'https')
    && headers.forwarded === undefined && headers.via === undefined
}

/** A local reverse proxy must supply one complete, unambiguous forwarding hop. */
export function relayProtocol(headers: Readonly<Record<string, unknown>>, peerAddress: string | undefined): 'http' | 'https' | undefined {
  const protocol = headers['x-forwarded-proto']
  const xff = typeof headers['x-forwarded-for'] === 'string' ? headers['x-forwarded-for'].trim() : ''
  if (!loopbackAddress(peerAddress) || headers.forwarded !== undefined || headers.via !== undefined
    || xff.length === 0 || xff.includes(',') || isIP(xff) === 0
    || !validHostHeader(headers['x-forwarded-host'])
    || (protocol !== 'https' && protocol !== 'http')) return undefined
  return protocol
}

/** Browser origin checks supplement credential possession; they never grant identity. */
export function assertRequestOrigin(headers: Readonly<Record<string, unknown>>, peerAddress: string | undefined, tls: boolean, listenHost: string): boolean {
  const forwarded = relayProtocol(headers, peerAddress)
  if (headers['sec-fetch-site'] === 'cross-site') return false
  const rawHost = forwarded === undefined ? headers.host : headers['x-forwarded-host']
  if (!validHostHeader(rawHost)) return false
  let target: URL
  try { target = new URL(`${forwarded ?? (tls ? 'https' : 'http')}://${rawHost}`) } catch { return false }
  if (target.username !== '' || target.password !== '' || target.pathname !== '/' || target.search !== '' || target.hash !== '') return false
  const hostname = target.hostname.replace(/^\[|\]$/gu, '').toLowerCase()
  const normalizedListen = listenHost.replace(/^\[|\]$/gu, '').toLowerCase()
  const explicitListenMatch = normalizedListen !== '0.0.0.0' && normalizedListen !== '::' && hostname === normalizedListen
  if (target.protocol === 'http:' && hostname !== 'localhost' && !loopbackAddress(hostname) && !explicitListenMatch) return false
  const origin = headers.origin
  if (origin === undefined) return true
  if (typeof origin !== 'string') return false
  try {
    const source = new URL(origin)
    if (source.protocol !== 'http:' && source.protocol !== 'https:') return false
    return source.origin === target.origin
  } catch { return false }
}
