import type { HarnessConfig } from '../config/schema.js'
import { ownEntry } from '../config/lookup.js'
import { fail } from '../core/domain.js'
import type { Store } from '../store/store.js'
import type { CapabilityRegistry } from './capabilities.js'

export function roleSettings(config: HarnessConfig, roleName: 'agent' | 'subagent', model?: string, effort?: string) {
  const role = config.roles[roleName]
  const selectedModel = model ?? role.model
  const selectedEffort = effort ?? role.modelReasoningEffort
  const selectedPreset = role.policyPreset
  if (selectedModel === null || selectedEffort === null || selectedPreset === null) {
    fail('CONFIG_INVALID', 503, `Role ${roleName} requires model, modelReasoningEffort and policyPreset.`)
  }
  return { model: selectedModel, modelReasoningEffort: selectedEffort, policyPreset: selectedPreset }
}

export function roleCapabilityIds(role: HarnessConfig['roles']['agent'], registry: CapabilityRegistry, store: Store, projectId: string) {
  const available = registry.list()
  // MCP discovery may be offline or a tool may have been withdrawn since the role was saved.
  return [...new Set([
    ...available.filter(definition => definition.defaultAssignment === 'all_new_agents').map(definition => definition.id),
    ...role.capabilities.filter(id => !id.startsWith('mcp:') || available.some(definition => definition.id === id))
  ])].filter(id => !store.isSkillDisabled(projectId, id))
}

export function initialCapabilities(config: HarnessConfig, roleName: 'agent' | 'subagent', policyPreset: string,
  registry: CapabilityRegistry, store: Store, projectId: string) {
  const role = config.roles[roleName]
  const preset = ownEntry(config.policyPresets, policyPreset)
  if (preset === undefined) fail('POLICY_PRESET_MISSING', 409, 'The selected Policy preset does not exist.')
  const capabilityIds = roleCapabilityIds(role, registry, store, projectId)
  return {
    capabilities: Object.fromEntries(capabilityIds.map((capabilityId) => {
      const definition = registry.get(capabilityId)
      return [capabilityId, preset.capabilities[capabilityId] ?? (definition.effect === 'read_only' ? 'read_only' : 'ask')]
    })),
    loadedCapabilities: capabilityIds.filter((capabilityId) => registry.get(capabilityId).loadMode === 'eager')
  }
}
