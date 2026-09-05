import { fail, type Json } from '../core/domain.js'
import type { ConfigRuntime } from '../config/runtime.js'
import type { Document } from '../store/store.js'
import type { AiModelGateway } from './model.js'
import { resolveReasoningEffort } from './profile.js'

export class AutoReviewer {
  constructor(readonly gateway: AiModelGateway, readonly config: ConfigRuntime) {}

  async review(goal: string, call: Document, signal: AbortSignal): Promise<boolean> {
    const snapshot = this.config.current
    const role = snapshot.config.roles['auto-review']
    if (role.model === null) fail('CONFIG_INVALID', 503, 'The auto-review role requires a model.')
    const primaryModel = role.model
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(new Error('Auto Review timed out.')), snapshot.config.autoReview.timeoutMs)
    signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true })
    const messages = [
      { role: 'system' as const, content: 'Review the proposed capability call against the user goal. Return only {"decision":"approve"} or {"decision":"reject"}.' },
      { role: 'user' as const, content: JSON.stringify({ goal: bounded(goal, snapshot.config.autoReview.goalMaxBytes), call }) }
    ]
    const candidates = [...Array.from({ length: role.providerRouting.retryMaxAttempts }, () => primaryModel), ...role.providerRouting.fallback]
    try {
      for (const model of candidates) {
        let response = ''
        try {
          const resolved = this.gateway.resolve(model, snapshot.config)
          for await (const event of this.gateway.stream({ model, reasoningEffort: resolveReasoningEffort(resolved.profile, role.modelReasoningEffort), maxOutputTokens: 64, signal: controller.signal, tools: [], messages }, snapshot.config)) {
            if (event.type === 'text') response += event.text
          }
          const decision = JSON.parse(response) as Readonly<Record<string, Json>>
          if (decision.decision === 'approve') return true
          if (decision.decision === 'reject') return false
        } catch {
          if (controller.signal.aborted) return false
        }
      }
    } finally {
      clearTimeout(timeout)
    }
    return false
  }
}

function bounded(value: string, maximum: number): string {
  const bytes = Buffer.from(value)
  return bytes.byteLength <= maximum ? value : bytes.subarray(0, maximum).toString()
}
