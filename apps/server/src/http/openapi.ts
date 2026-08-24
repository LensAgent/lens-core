type JsonSchema = Readonly<Record<string, unknown>>

const API_ACCESS_SECURITY = Object.freeze([
  Object.freeze({
    lensNativeClientKind: Object.freeze([]),
    lensNativeClientMac: Object.freeze([]),
    lensNativeHardwareId: Object.freeze([])
  }),
  Object.freeze({
    lensBrowserClientKind: Object.freeze([]),
    lensBrowserFingerprint: Object.freeze([])
  })
])

interface RegisteredRoute {
  readonly method: string
  readonly url: string
  readonly schema: Readonly<Record<string, unknown>>
}

export class OpenApiRouteRegistry {
  readonly #routes = new Map<string, RegisteredRoute>()

  record(route: {
    readonly method: string | readonly string[]
    readonly url: string
    readonly schema?: unknown
  }): void {
    const methods: readonly string[] = typeof route.method === 'string'
      ? [route.method]
      : route.method
    for (const rawMethod of methods) {
      const method = rawMethod.toUpperCase()
      if (method === 'HEAD') continue
      const schema = isRecord(route.schema) ? route.schema : {}
      this.#routes.set(`${method} ${route.url}`, { method, url: route.url, schema })
    }
  }

  document(): Readonly<Record<string, unknown>> {
    const paths: Record<string, Record<string, unknown>> = {}
    const routes = [...this.#routes.values()].sort((left, right) =>
      left.url.localeCompare(right.url) || left.method.localeCompare(right.method)
    )
    for (const route of routes) {
      const path = route.url.replace(/:([A-Za-z0-9_]+)/gu, '{$1}')
      const operations = paths[path] ?? {}
      operations[route.method.toLowerCase()] = operationFor(route)
      paths[path] = operations
    }
    return {
      openapi: '3.1.0',
      info: {
        title: 'Lens Core HTTP API',
        version: '1.0.0',
        description: 'Generated from the routes and request schemas registered by this Lens process.'
      },
      components: {
        securitySchemes: {
          lensNativeClientKind: headerSecurity(
            'X-Lens-Client-Kind', 'Use the fixed value native with the native MAC and hardware ID headers.'
          ),
          lensNativeClientMac: headerSecurity(
            'X-Lens-Client-Mac', 'Native device MAC used by the Lens device whitelist.'
          ),
          lensNativeHardwareId: headerSecurity(
            'X-Lens-Hardware-Id', 'Native hardware ID used by the Lens device whitelist.'
          ),
          lensBrowserClientKind: headerSecurity(
            'X-Lens-Client-Kind', 'Use the fixed value browser with the browser fingerprint header.'
          ),
          lensBrowserFingerprint: headerSecurity(
            'X-Lens-Browser-Fingerprint', 'Browser fingerprint used by the Lens device whitelist.'
          )
        }
      },
      paths
    }
  }
}

function operationFor(route: RegisteredRoute): Readonly<Record<string, unknown>> {
  const parameters = [
    ...parametersFor(route.schema.params, 'path'),
    ...parametersFor(route.schema.querystring, 'query'),
    ...parametersFor(route.schema.headers, 'header')
  ]
  const body = jsonSchema(route.schema.body)
  return {
    operationId: operationId(route.method, route.url),
    security: route.url.startsWith('/api/v1/') ? API_ACCESS_SECURITY : [],
    ...(parameters.length === 0 ? {} : { parameters }),
    ...(body === null ? {} : {
      requestBody: {
        required: true,
        content: { 'application/json': { schema: body } }
      }
    }),
    responses: {
      default: { description: 'Lens response. Domain routes use the documented Lens envelope.' }
    }
  }
}

function headerSecurity(name: string, description: string): Readonly<Record<string, string>> {
  return {
    type: 'apiKey',
    in: 'header',
    name,
    description: `${description} This is device-whitelist metadata, not a strong authentication secret.`
  }
}

function parametersFor(value: unknown, location: 'path' | 'query' | 'header'):
readonly Readonly<Record<string, unknown>>[] {
  const schema = jsonSchema(value)
  if (schema === null || !isRecord(schema.properties)) return []
  const required = new Set(Array.isArray(schema.required)
    ? schema.required.filter((item): item is string => typeof item === 'string')
    : [])
  return Object.entries(schema.properties).map(([name, property]) => ({
    name,
    in: location,
    required: location === 'path' || required.has(name),
    schema: jsonSchema(property) ?? {}
  }))
}

function operationId(method: string, url: string): string {
  const suffix = url.replace(/^\//u, '').replace(/[^A-Za-z0-9]+/gu, '_').replace(/^_|_$/gu, '')
  return `${method.toLowerCase()}_${suffix || 'root'}`
}

function jsonSchema(value: unknown): JsonSchema | null {
  if (!isRecord(value)) return null
  return JSON.parse(JSON.stringify(value)) as JsonSchema
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
