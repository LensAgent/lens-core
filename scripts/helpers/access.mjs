import { ACCESS_PERMISSIONS, authorityAllows, intersectProjects } from '../../src/contracts/authorization.ts'
import { LensError } from '../../src/core/domain.ts'

/** Explicit trusted ingress for HTTP business tests; authentication itself uses real PairStore fixtures. */
export function fixturePair(options = {}) {
  const read = value => typeof value === 'function' ? value() : value
  const current = () => ({
    clientId: options.clientId ?? 'fixture', authEpoch: 1, policyRevision: 1,
    permissions: options.permissions ?? (read(options.strongTrust) === false ? ['project.read'] : [...ACCESS_PERMISSIONS]),
    projectIds: options.projectIds ?? ['*']
  })
  const pair = {
    pairDigest: options.pairDigest ?? 'fixture',
    metadataRevision: options.metadataRevision ?? 0,
    async authorize(_headers, transport = 'http', correlationId = 'fixture') {
      if (read(options.authenticated) === false) throw new LensError('PAIR_REQUIRED', 403, 'Authentication required.')
      return { clientId: current().clientId, strongTrust: read(options.strongTrust) !== false,
        source: 'user', transport, correlationId, authorization: current() }
    },
    validateAuthority(authority, permission, projectId) {
      const latest = current()
      if (read(options.authenticated) === false || authority.clientId !== latest.clientId || authority.authEpoch !== latest.authEpoch) {
        throw new LensError('AUTHORIZATION_REVOKED', 403, 'The fixture principal is no longer authorized.')
      }
      const effective = { ...authority, permissions: authority.permissions.filter(item => latest.permissions.includes(item)),
        projectIds: intersectProjects(authority.projectIds, latest.projectIds) }
      if (!authorityAllows(effective, permission, projectId)) throw new LensError('PERMISSION_DENIED', 403, 'The fixture permission is not granted.')
      return effective
    },
    async requireStrong(headers) {
      pair.validateAuthority((await pair.authorize(headers)).authorization, 'config.write')
    }
  }
  return pair
}
