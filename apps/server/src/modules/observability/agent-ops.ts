import { digestJson } from '../../shared/codec.js'

export interface AgentOpsRecord {
  readonly sequence: number
  readonly event: string
  readonly occurredAt: string
  readonly attributes: Readonly<Record<string, unknown>>
  readonly digest: string
}

export class AgentOpsRecorder {
  readonly #records: AgentOpsRecord[] = []
  #sequence = 0

  constructor(private readonly capacity = 1024) {
    if (!Number.isSafeInteger(capacity) || capacity <= 0) throw new RangeError('AgentOps capacity must be positive.')
  }

  record(event: string, attributes: Readonly<Record<string, unknown>>, occurredAt = new Date().toISOString()): AgentOpsRecord {
    if (event.length === 0) throw new TypeError('AgentOps event must not be empty.')
    const safeAttributes = redact(attributes) as Readonly<Record<string, unknown>>
    const base = {
      sequence: ++this.#sequence,
      event,
      occurredAt,
      attributes: safeAttributes
    }
    const record = freezeDeep({ ...base, digest: digestJson({ version: 'agent-ops-record-v1', ...base }) })
    this.#records.push(record)
    if (this.#records.length > this.capacity) this.#records.splice(0, this.#records.length - this.capacity)
    return record
  }

  records(): readonly AgentOpsRecord[] {
    return Object.freeze([...this.#records])
  }
}

const SENSITIVE_KEY = /(^|[_-])(authorization|cookie|secret|password|token|api[_-]?key|credential|prompt|program|arguments?|result|content|body|path|cwd|environment|env|message|response|request)([_-]|$)/i

function redact(value: unknown, key = '', seen = new WeakSet<object>()): unknown {
  if (SENSITIVE_KEY.test(key)) return '[REDACTED]'
  if (Array.isArray(value)) return value.map((item) => redact(item, '', seen))
  if (typeof value !== 'object' || value === null) return value
  if (seen.has(value)) return '[REDACTED:CYCLE]'
  seen.add(value)
  const output: Record<string, unknown> = {}
  for (const [childKey, child] of Object.entries(value as Readonly<Record<string, unknown>>)) {
    output[childKey] = redact(child, childKey, seen)
  }
  return output
}

function freezeDeep<T>(value: T, seen = new WeakSet<object>()): T {
  if (typeof value !== 'object' || value === null || seen.has(value)) return value
  seen.add(value)
  for (const child of Object.values(value as Readonly<Record<string, unknown>>)) freezeDeep(child, seen)
  return Object.freeze(value)
}
