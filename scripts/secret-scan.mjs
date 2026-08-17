import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { resolve, relative } from 'node:path'

const repoRoot = execFileSync('git', ['rev-parse', '--show-toplevel'], {
  encoding: 'utf8'
}).trim()
const findings = []
const checkedPaths = new Set()

const PRIVATE_KEY_PATTERN = /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/
const PROVIDER_TOKEN_PATTERN = /\b(?:sk-(?:proj-)?[A-Za-z0-9]{20,}|sk-ant-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{20,}|npm_[A-Za-z0-9]{30,})\b/
const CLOUD_ACCESS_KEY_PATTERN = /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/
const GOOGLE_API_KEY_PATTERN = /\bAIza[0-9A-Za-z_-]{35}\b/
const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}\b/i
const GENERIC_ASSIGNMENT_PATTERN = /(?:api[_-]?key|secret|password|token|access[_-]?token|private[_-]?key|client[_-]?secret)\s*[:=]\s*(['"])([^'"]{16,})\1/i

const protectedSamples = [
  ['data/lens.db', true],
  ['artifacts/result.txt', true],
  ['runtime/state.json', true],
  ['tmp/output.tmp', true],
  ['build/app.js', true],
  ['dist/app.js', true],
  ['coverage/coverage-final.json', true],
  ['test-results/results.json', true],
  ['config/lens.jsonc', true],
  ['config/pair.json', true],
  ['logs/server.log', true],
  ['config/server.key', true],
  ['config/lens.example.jsonc', false],
  ['config/pair.example.json', false]
]

scanWorkingTree()
scanStagedFiles()
scanUntrackedFiles()
scanRecentCommits()
checkIgnoredPaths()
checkTrackedGeneratedPaths()

if (findings.length > 0) {
  for (const finding of findings) console.error(formatFinding(finding))
  process.exitCode = 1
} else {
  console.log('Secret scan passed: no high-confidence credential patterns or tracked generated files found.')
}

function scanWorkingTree() {
  for (const file of gitLines(['ls-files', '-z'])) {
    scanFile('working tree', file, () => {
      const absolutePath = resolve(repoRoot, file)
      return existsSync(absolutePath) ? readFileSync(absolutePath) : null
    })
  }
}

function scanStagedFiles() {
  for (const file of gitLines(['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z'])) {
    checkProtectedPath('staged', file)
    scanFile('staged', file, () => gitBlob(`:${file}`))
  }
}

function scanUntrackedFiles() {
  for (const file of gitLines(['ls-files', '--others', '--exclude-standard', '-z'])) {
    scanFile('untracked', file, () => {
      const absolutePath = resolve(repoRoot, file)
      return existsSync(absolutePath) ? readFileSync(absolutePath) : null
    })
  }
}

function scanRecentCommits() {
  for (const commit of gitLines(['rev-list', '--max-count=20', 'HEAD'])) {
    for (const file of gitLines(['diff-tree', '--root', '--no-commit-id', '--name-only', '--diff-filter=ACMR', '-r', '-z', commit])) {
      scanFile(`commit ${commit.slice(0, 12)}`, file, () => gitBlob(`${commit}:${file}`))
    }
  }
}

function scanFile(scope, file, readContent) {
  const key = `${scope}\u0000${file}`
  if (checkedPaths.has(key)) return
  checkedPaths.add(key)
  const content = readContent()
  if (content === null || isBinary(content)) return
  const lines = content.toString('utf8').split(/\r?\n/)
  lines.forEach((line, index) => {
    const category = detectSecret(line)
    if (category !== null) findings.push({ scope, file, line: index + 1, category })
  })
}

function detectSecret(line) {
  if (PRIVATE_KEY_PATTERN.test(line)) return 'private key header'
  if (PROVIDER_TOKEN_PATTERN.test(line)) return 'provider token'
  if (CLOUD_ACCESS_KEY_PATTERN.test(line)) return 'cloud access key'
  if (GOOGLE_API_KEY_PATTERN.test(line)) return 'Google API key'
  if (BEARER_PATTERN.test(line)) return 'Bearer credential'
  const generic = line.match(GENERIC_ASSIGNMENT_PATTERN)
  if (generic !== null && !isPlaceholder(generic[2])) return 'credential assignment'
  return null
}

function isPlaceholder(value) {
  const normalized = value.trim().toLowerCase()
  return normalized.length === 0
    || normalized.startsWith('<')
    || normalized.startsWith('${')
    || normalized.startsWith('$')
    || normalized.startsWith('process.env')
    || normalized.startsWith('import.meta.env')
    || normalized.startsWith('os.environ')
    || /^(?:your|replace|change|insert|enter|set|example|sample|dummy|fake|redacted|masked|placeholder|must[-_]not|not[-_]a[-_]real|not[-_]real|test)(?:[-_ ]|$)/.test(normalized)
}

function checkIgnoredPaths() {
  for (const [file, shouldBeIgnored] of protectedSamples) {
    const ignored = isIgnored(file)
    if (ignored !== shouldBeIgnored) {
      findings.push({
        scope: 'ignore rules',
        file,
        line: null,
        category: shouldBeIgnored ? 'runtime path is not ignored' : 'public template is ignored'
      })
    }
  }
}

function checkProtectedPath(scope, file) {
  if (isProtectedPath(file)) {
    findings.push({ scope, file, line: null, category: 'generated or runtime path is staged' })
  }
}

function checkTrackedGeneratedPaths() {
  for (const file of gitLines(['ls-files', '-z'])) {
    if (isProtectedPath(file)) {
      findings.push({ scope: 'tracked files', file, line: null, category: 'generated or runtime path is tracked' })
    }
  }
}

function isProtectedPath(file) {
  const normalized = file.replaceAll('\\', '/')
  if (/(^|\/)(?:data|artifacts|runtime|tmp|temp|\.cache|build|dist|coverage|\.nyc_output|test-results|playwright-report|test-data|testdata|fixtures|__fixtures__|snapshots|test-output)(?:\/|$)/i.test(normalized)) return true
  if (/(^|\/)(?:[^/]+\.(?:db|db-shm|db-wal|log|pem|key|crt|p12|pfx|jks))$/i.test(normalized)) return true
  if (/^config\/(?!lens\.example\.jsonc$|pair\.example\.json$)/i.test(normalized)) return true
  return false
}

function isIgnored(file) {
  try {
    execFileSync('git', ['check-ignore', '--no-index', '--quiet', '--', file], {
      cwd: repoRoot,
      stdio: 'ignore'
    })
    return true
  } catch {
    return false
  }
}

function isBinary(content) {
  const sample = content.subarray(0, Math.min(content.length, 8192))
  return sample.includes(0)
}

function formatFinding(finding) {
  const location = finding.line === null ? finding.file : `${finding.file}:${finding.line}`
  return `[${finding.scope}] ${location}: ${finding.category}`
}

function gitLines(args) {
  const output = execGit(args)
  const values = output.includes('\0') ? output.split('\0') : output.split(/\r?\n/)
  return values.filter((value) => value.length > 0)
}

function gitBlob(revisionPath) {
  try {
    return execFileSync('git', ['show', revisionPath], {
      cwd: repoRoot,
      stdio: ['ignore', 'pipe', 'ignore']
    })
  } catch {
    return null
  }
}

function execGit(args) {
  return execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' })
}
