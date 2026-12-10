/**
 * Who may be approved without a person deciding.
 *
 * Separate from the store that applies it so the rule can be read and tested on its own. It governs access to
 * Sessions, Providers and every file Capability Core exposes, which is not a decision to leave implicit in the
 * middle of a request handler.
 */

/**
 * Whether a socket address is on this machine.
 *
 * Must be given the raw socket address. A forwarded header is supplied by the caller, so deriving locality from
 * one would let anyone claim it.
 */
export function loopbackAddress(address: string | undefined): boolean {
  // Absent for a non-IP socket. Refusing is the safe answer: the caller cannot be shown to be local.
  if (address === undefined) return false
  // A dual-stack listener reports an IPv4 peer as `::ffff:127.0.0.1`.
  const normalized = (address.startsWith('::ffff:') ? address.slice('::ffff:'.length) : address).toLowerCase()
  if (normalized === '::1') return true
  // Every octet checked rather than just the `127.` prefix, so nothing that merely begins with it can pass. Node
  // reports addresses and not names, so `127.0.0.1.example.com` cannot arrive here -- but this decides who
  // reaches the API, and a rule that would accept such a string if it ever could is not one to keep.
  const octets = normalized.split('.')
  if (octets.length !== 4) return false
  if (!octets.every((octet) => /^\d{1,3}$/u.test(octet) && Number(octet) <= 255)) return false
  return octets[0] === '127'
}

/** Headers that mean something forwarded this request rather than originating it. */
const RELAY_HEADERS = ['x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-forwarded-port', 'forwarded', 'via'] as const

/**
 * Whether the request reached Core through something else.
 *
 * This is what stops a relay from lending its own locality to whoever is behind it. Facet's host proxies browser
 * traffic to Core from loopback, so without this every caller that can reach Facet -- from any machine -- would
 * look local to Core and be approved automatically.
 *
 * Presence is the whole test, and it does not matter whether the header can be trusted. A relay that sets it
 * honestly is excluded, and a caller that forges one only manages to exclude itself.
 */
export function isRelayed(headers: Readonly<Record<string, unknown>>): boolean {
  return RELAY_HEADERS.some((name) => {
    const value = headers[name]
    if (typeof value === 'string') return value.trim() !== ''
    return Array.isArray(value) && value.length > 0
  })
}

/**
 * Whether an unknown caller may be approved on first contact.
 *
 * Three conditions, each earning its place.
 *
 * The connection comes from this machine, judged by the socket rather than by anything the caller can set.
 *
 * It identifies itself as a native component. Loopback alone is not enough, because a web page can reach
 * 127.0.0.1 and a browser fingerprint is whatever the other end says it is. A local process running as this user
 * could already read the same files directly, so granting it access adds no exposure; a browser is not in that
 * position, and still needs a person.
 *
 * Nothing relayed the request. Otherwise Facet's proxy would extend its own locality to every caller behind it.
 */
export function qualifiesForAutoApproval(
  kind: 'native' | 'browser',
  peerAddress: string | undefined,
  headers: Readonly<Record<string, unknown>>
): boolean {
  return kind === 'native' && loopbackAddress(peerAddress) && !isRelayed(headers)
}

/** Only the local Facet relay may describe another local client for enrollment. */
export function localPairingRequest(peerAddress: string | undefined, headers: Readonly<Record<string, unknown>>): boolean {
  if (!loopbackAddress(peerAddress)) return false
  if (!isRelayed(headers)) return true
  return typeof headers['x-forwarded-for'] === 'string' && loopbackAddress(headers['x-forwarded-for'])
    && typeof headers['x-forwarded-host'] === 'string'
    && (headers['x-forwarded-proto'] === 'http' || headers['x-forwarded-proto'] === 'https')
    && headers.forwarded === undefined && headers.via === undefined
}

/** A local reverse proxy must supply one complete, unambiguous forwarding hop. */
export function relayProtocol(headers: Readonly<Record<string, unknown>>, peerAddress: string | undefined): 'http' | 'https' | undefined {
  const protocol = headers['x-forwarded-proto']
  if (!loopbackAddress(peerAddress) || headers.forwarded !== undefined || headers.via !== undefined ||
    typeof headers['x-forwarded-for'] !== 'string' || !headers['x-forwarded-for'] || headers['x-forwarded-for'].includes(',') ||
    typeof headers['x-forwarded-host'] !== 'string' || (protocol !== 'https' && protocol !== 'http')) return undefined
  return protocol
}

/** Browser origin checks supplement credential possession; they never grant identity. */
export function assertRequestOrigin(headers: Readonly<Record<string, unknown>>, peerAddress: string | undefined, tls: boolean, listenHost: string): boolean {
  const forwarded = relayProtocol(headers, peerAddress)
  if (headers['sec-fetch-site'] === 'cross-site') return false
  const rawHost = forwarded === undefined ? headers.host : headers['x-forwarded-host']
  if (typeof rawHost !== 'string' || /[\s,/@\\]/u.test(rawHost)) return false
  let target: URL
  try { target = new URL(`${forwarded ?? (tls ? 'https' : 'http')}://${rawHost}`) } catch { return false }
  const hostname = target.hostname.replace(/^\[|\]$/gu, '')
  if (target.protocol === 'http:' && hostname !== 'localhost' && !loopbackAddress(hostname) && hostname !== listenHost) return false
  const origin = headers.origin
  if (origin === undefined) return true
  if (typeof origin !== 'string') return false
  try {
    const source = new URL(origin)
    if (source.protocol !== 'http:' && source.protocol !== 'https:') return false
    return source.origin === target.origin
  } catch { return false }
}
