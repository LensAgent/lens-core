import { jsonRecord } from './codec.js'
import type { Json } from './domain.js'

export function backgroundReceipt(call: Readonly<Record<string, Json>>): Json {
  if (typeof call.id !== 'string') throw new TypeError('A background receipt requires a Call ID.')
  const receipt = { call_id: call.id, state: call.state ?? null, background: true }
  const terminalId = call.capability_id === 'terminal_command_run' ? call.terminal_id
    : call.capability_id === 'terminal_interact' || call.capability_id === 'terminal_read'
      ? jsonRecord(call.input)?.terminal_id : undefined
  return typeof terminalId === 'string' ? { ...receipt, terminal_id: terminalId } : receipt
}
