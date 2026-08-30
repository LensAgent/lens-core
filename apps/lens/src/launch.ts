import { launchCore, type LaunchOptions, type LensRuntime } from './core/host.js'

export type { LaunchOptions, LensRuntime } from './core/host.js'

export function launch(options: LaunchOptions = {}): Promise<LensRuntime> {
  return launchCore(options)
}
