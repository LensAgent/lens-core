import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { ConfigRuntime } from '../config/runtime.js'
import { fail, LensError } from '../core/domain.js'

/** Source and built entry modules both resolve the template from their own package. */
const template = new URL('../../config/lens.example.jsonc', import.meta.url)

export interface InitializationResult {
  readonly status: 'created' | 'already_exists'
  readonly path: string
}

export async function initializeConfig(root: string, configPath?: string): Promise<InitializationResult> {
  const config = new ConfigRuntime(root, configPath)
  if (await existingFile(config.path)) return { status: 'already_exists', path: config.path }

  let source: string
  try {
    source = await readFile(template, 'utf8')
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error
    fail('CONFIG_TEMPLATE_MISSING', 500, 'The Core package is missing its configuration template. Reinstall a complete package.')
  }
  try {
    config.parse(source)
  } catch (error) {
    if (!(error instanceof LensError) || error.code !== 'CONFIG_INVALID') throw error
    fail('CONFIG_TEMPLATE_INVALID', 500, 'The Core package contains an invalid configuration template. Reinstall a complete package.', error.details)
  }

  await mkdir(dirname(config.path), { recursive: true, mode: 0o700 })
  try {
    await writeFile(config.path, source, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
  } catch (error) {
    // Another initializer may have created the file after the first existence check.
    if (errorCode(error) === 'EEXIST' && await existingFile(config.path)) return { status: 'already_exists', path: config.path }
    throw error
  }
  return { status: 'created', path: config.path }
}

async function existingFile(path: string): Promise<boolean> {
  try {
    const entry = await lstat(path)
    if (entry.isFile() || entry.isSymbolicLink()) return true
    fail('CONFIG_TARGET_INVALID', 400, 'The configuration target exists but is not a file.')
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error
    return false
  }
}

function errorCode(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : undefined
}
