import type {
  CapabilityDefinition,
  EffectScope
} from '../../../../../packages/contracts/src/index.js'

export function analyzeCapabilityEffect(
  definition: CapabilityDefinition,
  argumentsValue: Readonly<Record<string, unknown>>
): EffectScope {
  if (definition.staticEffectScope !== undefined) return definition.staticEffectScope
  if (definition.effectAnalyzerId === 'core.capability-search') {
    return Array.isArray(argumentsValue.load) && argumentsValue.load.length > 0
      ? 'workspace_write'
      : 'read_only'
  }
  if (definition.effectAnalyzerId === 'core.skill') return 'read_only'
  if (definition.effectAnalyzerId === 'core.lsp') {
    if (typeof argumentsValue.method !== 'string' || !isAllowedLspMethod(argumentsValue.method)) return 'full'
    return isLspWriteMethod(argumentsValue.method) ? 'workspace_write' : 'read_only'
  }
  return 'full'
}

export function isLspWriteMethod(method: string): boolean {
  return method === 'textDocument/rename'
    || method === 'textDocument/codeAction'
}

const ALLOWED_LSP_METHODS = new Set([
  'textDocument/didOpen', 'textDocument/didChange', 'textDocument/didClose', 'textDocument/didSave',
  'textDocument/diagnostic', 'textDocument/hover', 'textDocument/definition',
  'textDocument/references', 'textDocument/rename', 'textDocument/codeAction',
  'textDocument/completion', 'workspace/diagnostic', 'workspace/symbol'
])

export function isAllowedLspMethod(method: string): boolean {
  return ALLOWED_LSP_METHODS.has(method)
}

export function capabilityManifestEffectScopes(
  definition: CapabilityDefinition
): readonly EffectScope[] {
  if (definition.staticEffectScope !== undefined) return [definition.staticEffectScope]
  if (definition.effectAnalyzerId === 'core.capability-search') return ['read_only', 'workspace_write']
  if (definition.effectAnalyzerId === 'core.skill') return ['read_only']
  if (definition.effectAnalyzerId === 'core.lsp') return ['read_only', 'workspace_write', 'full']
  return ['full']
}
