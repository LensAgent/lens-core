const PROCESS_BOOTSTRAP_ENVIRONMENT_KEYS = new Set([
  'COMSPEC',
  'LANG',
  'LANGUAGE',
  'LC_ALL',
  'LC_CTYPE',
  'PATH',
  'PATHEXT',
  'SYSTEMROOT',
  'TEMP',
  'TMP',
  'TMPDIR',
  'TZ',
  'WINDIR'
])

const PROCESS_EXPLICIT_ENVIRONMENT_KEYS = new Set([
  'APPDATA',
  'CI',
  'HOME',
  'HOMEDRIVE',
  'HOMEPATH',
  'LOCALAPPDATA',
  'NODE_ENV',
  'NO_PROXY',
  'TEMP',
  'TMP',
  'TMPDIR',
  'USER',
  'USERPROFILE',
  'USERNAME',
  'XDG_CACHE_HOME',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME'
])

export function restrictedProcessEnvironment(
  explicit: Readonly<Record<string, string>> = {}
): Readonly<Record<string, string>> {
  const environment = new Map<string, readonly [key: string, value: string]>()
  const caseInsensitive = process.platform === 'win32'
  const normalizedKey = (key: string): string => caseInsensitive ? key.toUpperCase() : key
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || !PROCESS_BOOTSTRAP_ENVIRONMENT_KEYS.has(normalizedKey(key))) continue
    environment.set(normalizedKey(key), [key, value])
  }
  for (const [key, value] of Object.entries(explicit)) {
    if (!PROCESS_BOOTSTRAP_ENVIRONMENT_KEYS.has(normalizedKey(key))
      && !PROCESS_EXPLICIT_ENVIRONMENT_KEYS.has(normalizedKey(key))) continue
    environment.set(normalizedKey(key), [key, value])
  }
  return Object.fromEntries(environment.values())
}
