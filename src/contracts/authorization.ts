/** Permissions granted to a paired client. New operations require an explicit grant. */
export const ACCESS_PERMISSIONS = [
  'project.read', 'project.write', 'project.create', 'run.start', 'run.cancel',
  'file.read', 'file.write', 'process.execute', 'network.use', 'host.full_access',
  'config.read', 'config.write', 'credential.reveal', 'pair.manage', 'runtime.manage'
] as const

export type AccessPermission = typeof ACCESS_PERMISSIONS[number]

/** Server-created authority retained with a message, run, or direct call. */
export interface RunAuthority {
  readonly clientId: string
  readonly authEpoch: number
  readonly policyRevision: number
  readonly permissions: readonly AccessPermission[]
  /** The literal * explicitly grants every project; an empty list grants none. */
  readonly projectIds: readonly string[]
}

export type AuthorityValidator = (authority: RunAuthority, permission: AccessPermission, projectId?: string) => RunAuthority

export function authorityAllows(authority: RunAuthority, permission: AccessPermission, projectId?: string): boolean {
  return authority.permissions.includes(permission)
    && (projectId === undefined || authority.projectIds.includes('*') || authority.projectIds.includes(projectId))
}

export function intersectProjects(left: readonly string[], right: readonly string[]): readonly string[] {
  if (left.includes('*')) return right
  if (right.includes('*')) return left
  return left.filter(project => right.includes(project))
}
