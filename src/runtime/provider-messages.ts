import type { ModelMessage } from '../core/domain.js'

/** Preserve the initial system header; later Lens instructions use marked user content.
 * Lowering never depends on future messages, so appending cannot rewrite earlier roles.
 */
export function anthropicMessages(messages: readonly ModelMessage[]): readonly ModelMessage[] {
  const firstHistory = messages.findIndex(message => message.role !== 'system')
  const headerLength = firstHistory < 0 ? messages.length : firstHistory
  return messages.map((message, index) => index >= headerLength && message.role === 'system'
    ? { ...message, role: 'user', content: `Lens instruction update:\n${message.content}` } : message)
}
