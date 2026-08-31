export * from '../../../../packages/contracts/src/index.js'

import type { Json } from '../../../../packages/contracts/src/index.js'

export class LensError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
    readonly details: Readonly<Record<string, Json>> = {}
  ) {
    super(message)
    this.name = 'LensError'
  }
}

export class UserInputRequiredError extends Error {
  constructor(readonly prompt: Json) {
    super('The Call requires user input.')
    this.name = 'UserInputRequiredError'
  }
}

export function fail(
  code: string,
  status: number,
  message: string,
  details?: Readonly<Record<string, Json>>
): never {
  throw new LensError(code, status, message, details)
}
