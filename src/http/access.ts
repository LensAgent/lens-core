import type { AccessPermission } from '../contracts/authorization.js'

/** Route-owned actions. Resource ownership is resolved separately from untrusted arguments. */
export function routePermissions(method: string, path: string): readonly AccessPermission[] {
  const read = method === 'GET' || method === 'HEAD'
  if (path === '/api/v1/access' || path === '/api/v1/openapi.json') return []
  if (path === '/api/v1/config/options') return ['project.read']
  if (path.endsWith('/workspaces/:workspace_id/shells')) return ['project.read', 'process.execute']
  if (path.endsWith('/worktrees/:call_id/status')) return ['project.read', 'file.read', 'process.execute']
  if (path.startsWith('/api/v1/config/model-catalogs/') && !read) return ['config.read', 'credential.reveal', 'config.write', 'network.use']
  if (path.startsWith('/api/v1/config/files')) return read ? ['config.read', 'credential.reveal', 'pair.manage'] : ['config.write', 'pair.manage']
  if (path.startsWith('/api/v1/config')) return read ? ['config.read', 'credential.reveal'] : ['config.write']
  if (path.startsWith('/api/v1/runtime/') && path !== '/api/v1/runtime/operations') return ['runtime.manage']
  if (path.endsWith('/audit')) return ['runtime.manage', 'project.read']
  if (path === '/api/v1/executors' || path.startsWith('/api/v1/projects/browse') || path === '/api/v1/projects/choose-folder') return ['project.create']
  if (path === '/api/v1/projects' && !read) return ['project.create']
  if (read || path.endsWith('/batch') || path.endsWith('/preview') || path.endsWith('/revert-preview')) return ['project.read']
  if (path.endsWith('/cancel')) return ['project.read', 'run.cancel']
  if (path === '/api/v1/calls' || /\/(?:messages|retry|subagents|subagent-messages|compact|approve|answer|side-questions)$/u.test(path)
    || path.endsWith('/side-questions/:side_agent_id/include')
    || method === 'POST' && path === '/api/v1/tasks/:task_id/sessions') return ['project.write', 'run.start']
  return ['project.write']
}

export function globalAccessRoute(path: string): boolean {
  return path === '/api/v1/access' || path === '/api/v1/openapi.json' || path === '/api/v1/projects'
    || path === '/api/v1/executors' || path.startsWith('/api/v1/projects/browse') || path === '/api/v1/projects/choose-folder'
    || path.startsWith('/api/v1/config') && path !== '/api/v1/config/options'
    || path.startsWith('/api/v1/runtime/') && path !== '/api/v1/runtime/operations' && path !== '/api/v1/runtime/maintenance/run'
}
