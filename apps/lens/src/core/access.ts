import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fail } from './domain.js'

export class AccessControl {
  readonly #path: string
  #verified = new Set<string>()

  constructor(root: string, relativePath: string) {
    this.#path = resolve(root, relativePath)
  }

  async load(): Promise<void> {
    let document: unknown
    try {
      document = JSON.parse(await readFile(this.#path, 'utf8'))
    } catch {
      fail('PAIR_FILE_INVALID', 503, 'The pair file could not be loaded.')
    }
    if (typeof document !== 'object' || document === null || Array.isArray(document)) {
      fail('PAIR_FILE_INVALID', 503, 'The pair file is invalid.')
    }
    const clients = (document as Readonly<Record<string, unknown>>).clients
    if (!Array.isArray(clients)) fail('PAIR_FILE_INVALID', 503, 'The pair file is invalid.')
    this.#verified = new Set(clients.flatMap((client) => {
      if (typeof client === 'string') return [client]
      if (typeof client !== 'object' || client === null || Array.isArray(client)) return []
      const value = client as Readonly<Record<string, unknown>>
      const id = typeof value.client_id === 'string' ? value.client_id : typeof value.clientId === 'string' ? value.clientId : null
      return id !== null && value.isVerified === true ? [id] : []
    }))
  }

  authorize(headers: Readonly<Record<string, string | string[] | undefined>>): string {
    const value = headers['x-lens-client-id']
    const clientId = Array.isArray(value) ? value[0] : value
    if (typeof clientId !== 'string' || clientId.length === 0) fail('CLIENT_ID_REQUIRED', 401, 'A client identity is required.')
    if (!this.#verified.has(clientId)) fail('CLIENT_UNVERIFIED', 403, 'The client is not verified.')
    return clientId
  }
}
