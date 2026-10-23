import { fail, type ModelMessage } from '../core/domain.js'

/** Native Anthropic system updates have stricter placement than the other protocols.
 * User mode is an explicit authority tradeoff and never depends on future messages.
 */
export function anthropicMessages(messages: readonly ModelMessage[], mode: 'native' | 'user'): readonly ModelMessage[] {
  const firstHistory = messages.findIndex(message => message.role !== 'system')
  const headerLength = firstHistory < 0 ? messages.length : firstHistory
  if (mode === 'user') {
    return messages.map((message, index) => index >= headerLength && message.role === 'system'
      ? { ...message, role: 'user', content: `Lens instruction update:\n${message.content}` } : message)
  }
  for (let index = headerLength; index < messages.length; index += 1) {
    if (messages[index]?.role !== 'system') continue
    // This installed SDK hoists the first system block if there is no initial header.
    if (headerLength === 0) fail('MODEL_MESSAGE_ORDER_UNSUPPORTED', 400, 'Native Anthropic system updates require an initial system message. Explicit user mode preserves their position with user authority.')
    const preceding = messages[index - 1]
    while (messages[index + 1]?.role === 'system') index += 1
    const following = messages[index + 1]
    if ((preceding?.role !== 'user' && preceding?.role !== 'tool') || (following !== undefined && following.role !== 'assistant')) {
      fail('MODEL_MESSAGE_ORDER_UNSUPPORTED', 400, 'Native Anthropic system updates must follow a user or complete tool-result group, and precede an assistant or end the request. Explicit user mode preserves arbitrary positions with user authority.')
    }
  }
  return messages
}
