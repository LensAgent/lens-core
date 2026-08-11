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
  return 'full'
}

export function capabilityManifestEffectScopes(
  definition: CapabilityDefinition
): readonly EffectScope[] {
  if (definition.staticEffectScope !== undefined) return [definition.staticEffectScope]
  if (definition.effectAnalyzerId === 'core.capability-search') return ['read_only', 'workspace_write']
  return ['full']
}
