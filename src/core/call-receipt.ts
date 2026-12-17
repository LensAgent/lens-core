import { digest, jsonRecord } from './codec.js'
import type { Json } from './domain.js'

// The launch Call is known before admission. The Executor still checks ownership.
export function commandSessionId(launchCallId: string): string {
  return digest(['terminal_command_run', launchCallId])
}

export function backgroundReceipt(call: Readonly<Record<string, Json>>): Json {
  if (typeof call.id !== 'string') throw new TypeError('A background receipt requires a Call ID.')
  const receipt = { call_id: call.id, state: call.state ?? null, background: true }
  if (call.capability_id !== 'terminal_command_run') return receipt
  const input = jsonRecord(call.input)
  const session = typeof input?.session_id === 'string' ? input.session_id
    : commandSessionId(typeof input?.launch_call_id === 'string' ? input.launch_call_id : receipt.call_id)
  return { ...receipt, session_id: session }
}
