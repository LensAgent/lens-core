import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import { isLensError, type ModelGatewayConfig } from '../../../packages/contracts/src/index.js'
import {
  assertModelCredentialAvailable,
  modelCredentialStatus
} from '../src/modules/model/model-gateway.js'

const ENV_NAME = 'LENS_TEST_PROVIDER_CREDENTIAL'
afterEach(() => { Reflect.deleteProperty(process.env, ENV_NAME) })

function config(apiKey: unknown): ModelGatewayConfig {
  return {
    providers: {
      test: {
        adapter: '@ai-sdk/openai',
        options: { apiKey },
        models: { model: {} }
      }
    }
  }
}

void describe('Provider credential availability', () => {
  void it('reports required environment credentials without returning their value', () => {
    const current = config({ env: ENV_NAME })
    assert.equal(modelCredentialStatus(current, 'test/model'), 'missing')
    assert.throws(
      () => assertModelCredentialAvailable(current, 'test/model'),
      (error: unknown) => isLensError(error)
        && error.code === 'PROVIDER_CREDENTIAL_MISSING'
        && error.httpStatus === 503
        && error.details?.provider_id === 'test'
    )

    process.env[ENV_NAME] = 'secret-value-that-must-not-be-returned'
    assert.equal(modelCredentialStatus(current, 'test/model'), 'available')
    assert.doesNotThrow(() => assertModelCredentialAvailable(current, 'test/model'))
  })

  void it('treats absent and optional credentials as not required', () => {
    assert.equal(modelCredentialStatus(config(undefined), 'test/model'), 'not_required')
    assert.equal(modelCredentialStatus(config({ env: ENV_NAME, optional: true }), 'test/model'), 'not_required')
    assert.equal(modelCredentialStatus(config('inline-secret'), 'test/model'), 'available')
  })
})
