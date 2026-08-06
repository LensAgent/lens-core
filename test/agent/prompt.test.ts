import { describe, expect, it } from 'vitest'
import { buildAgentPrompt } from '../../apps/server/src/modules/agent/runtime.js'
import type { CapabilityDefinition } from '../../packages/contracts/src/index.js'

const instructionDefinition: CapabilityDefinition = {
  id: 'guided_echo',
  version: '1',
  name: 'Guided Echo',
  kind: 'function',
  shortDescription: 'Echo with guidance.',
  searchHints: [],
  loadMode: 'eager',
  modelSurfaces: ['prompt_instruction'],
  promptText: 'Always confirm the echoed text verbatim.',
  adapterId: 'test.guided-echo',
  staticEffectScope: 'read_only',
  timeoutMs: 1000,
  outputLimitBytes: 1000
}

const toolDefinition: CapabilityDefinition = {
  id: 'plain_tool',
  version: '1',
  name: 'Plain Tool',
  kind: 'tool',
  shortDescription: 'A callable-only capability.',
  searchHints: [],
  loadMode: 'deferred',
  modelSurfaces: ['callable_schema'],
  adapterId: 'test.plain-tool',
  staticEffectScope: 'read_only',
  timeoutMs: 1000,
  outputLimitBytes: 1000
}

describe('Agent Prompt assembly', () => {
  it('injects prompt_instruction definitions before the effective context', () => {
    const prompt = buildAgentPrompt(
      [{ role: 'user', text: 'hello' }],
      [instructionDefinition, toolDefinition]
    )
    expect(prompt).toContain('SYSTEM: [Capability Instructions]')
    expect(prompt).toContain('Guided Echo (guided_echo):\nAlways confirm the echoed text verbatim.')
    expect(prompt).toContain('USER: hello')
    expect(prompt.indexOf('Capability Instructions')).toBeLessThan(prompt.indexOf('USER: hello'))
    expect(prompt).not.toContain('Plain Tool')
  })

  it('leaves the prompt unchanged when no prompt_instruction definitions are loaded', () => {
    expect(buildAgentPrompt([{ role: 'user', text: 'hello' }])).toBe('USER: hello')
    expect(buildAgentPrompt([{ role: 'user', text: 'hello' }], [toolDefinition])).toBe('USER: hello')
  })
})
