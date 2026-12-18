import { jsonRecord } from '../core/codec.js'
import { isWaitTool } from './time.js'
import type { Json, ModelTool } from '../core/domain.js'

function typeOf(schema?: Json): string {
  const data = jsonRecord(schema ?? null)
  if (!data) return 'Json'
  if ('const' in data) return JSON.stringify(data.const)
  if (Array.isArray(data.enum)) return data.enum.map(v => JSON.stringify(v)).join('|')
  // Object-level allOf/oneOf commonly encode conditional requirements.
  // Keep the declared fields even when those constraints are not expressible here.
  const union = data.properties ? undefined : data.anyOf ?? data.oneOf
  if (Array.isArray(union)) return union.map(typeOf).join('|')
  if (!data.properties && Array.isArray(data.allOf)) return data.allOf.map((s: Json) => '(' + typeOf(s) + ')').join('&')
  if (data.type === 'array') return 'Array<' + typeOf(data.items) + '>'
  if (data.type === 'object') {
    const required = new Set(Array.isArray(data.required) ? data.required : [])
    const fields = Object.entries(jsonRecord(data.properties ?? null) ?? {}).map(([key, value]) =>
      JSON.stringify(key) + (required.has(key) ? ':' : '?:') + typeOf(value))
    return fields.length ? '{' + fields.join(';') + '}' : 'Record<string,Json>'
  }
  if (data.type === 'integer') return 'number'
  return typeof data.type === 'string' ? data.type : 'Json'
}

export function programTools(native: readonly ModelTool[], loaded: readonly ModelTool[]): readonly ModelTool[] {
  const ids = new Set(native.map(entry => entry.id))
  if (!ids.has('programmatic_tool_run')) return native
  const declarations = loaded.filter(tool => !ids.has(tool.id)).map(tool =>
    '// ' + tool.description.replace(/[\r\n]+/gu, ' ') + '\n' +
    JSON.stringify(tool.id) + '(args:' + typeOf(tool.inputSchema) +
    (isWaitTool(tool.id) ? '):Promise<Result<' + typeOf(tool.outputSchema) + '>>;'
      : ',options?:Wait):Promise<Result<' + typeOf(tool.outputSchema) + '>|Receipt>;'))
  if (!declarations.length) return native
  return native.map(tool => tool.id === 'programmatic_tool_run' ? { ...tool, description: tool.description +
    '\nNative tools use their existing schemas. Additional loaded tools:\ntype Json=null|boolean|number|string|Json[]|{[k:string]:Json}; type Wait={timeout_ms?:number}; type Receipt={call_id:string,state:string,background:true,terminal_id?:string}; type Result<T>={content:T,outcome:string,error_code:string|null,artifact_ids?:string[]};\ndeclare const tools:{\n' +
    declarations.join('\n') + '\n}' } : tool)
}
