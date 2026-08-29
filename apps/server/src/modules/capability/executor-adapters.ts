// Executor-backed replacements for the in-process file/terminal/git/search
// capability adapters previously defined directly in core.ts. Every one of
// these calls out to the Executor service over gRPC (see
// modules/executor/client.ts) instead of touching the filesystem/subprocess
// APIs in this process — this is the "adapters become thin gRPC clients"
// integration shape.
//
// git_run and internet_search are net-new capabilities that did not exist
// before this change.

import { Type } from '@sinclair/typebox'
import type { AdapterInput, AdapterOutput, CapabilityAdapter, CapabilityDefinition } from '../../../../../packages/contracts/src/index.js'
import type { ExecutorClient } from '../executor/client.js'

export const executorFileReadDefinition: CapabilityDefinition = {
  id: 'read_file',
  version: '1.0.0',
  name: 'Read File',
  kind: 'tool',
  shortDescription: 'Read a UTF-8 file under the configured project.',
  searchHints: ['file', 'read', 'project'],
  loadMode: 'deferred',
  modelSurfaces: ['callable_schema'],
  inputSchema: Type.Object({ path: Type.String({ minLength: 1 }) }, { additionalProperties: false }),
  adapterId: 'core.read-file',
  staticEffectScope: 'read_only',
  concurrencyAnalyzerId: 'core.file',
  defaultAssignment: 'all_new_agents',
  timeoutMs: 30000,
  outputLimitBytes: 1048576
}

export const executorFileWriteDefinition: CapabilityDefinition = {
  id: 'write_file',
  version: '1.0.0',
  name: 'Write File',
  kind: 'tool',
  shortDescription: 'Write a UTF-8 file under the configured project.',
  searchHints: ['file', 'write', 'project'],
  loadMode: 'deferred',
  modelSurfaces: ['callable_schema'],
  inputSchema: Type.Object({ path: Type.String({ minLength: 1 }), content: Type.String() }, { additionalProperties: false }),
  adapterId: 'core.write-file',
  staticEffectScope: 'workspace_write',
  concurrencyAnalyzerId: 'core.file',
  defaultAssignment: 'all_new_agents',
  timeoutMs: 30000,
  outputLimitBytes: 1048576
}

export const executorEditFileDefinition: CapabilityDefinition = {
  id: 'edit_file',
  version: '1.0.0',
  name: 'Edit File',
  kind: 'tool',
  shortDescription: 'Replace an exact string in a UTF-8 project file.',
  searchHints: ['file', 'edit', 'replace', 'patch'],
  loadMode: 'deferred',
  modelSurfaces: ['callable_schema'],
  inputSchema: Type.Object({
    path: Type.String({ minLength: 1 }),
    old_string: Type.String({ minLength: 1 }),
    new_string: Type.String(),
    replace_all: Type.Optional(Type.Boolean())
  }, { additionalProperties: false }),
  adapterId: 'core.edit-file',
  staticEffectScope: 'workspace_write',
  concurrencyAnalyzerId: 'core.file',
  defaultAssignment: 'all_new_agents',
  timeoutMs: 30000,
  outputLimitBytes: 262144
}

export const executorGlobDefinition: CapabilityDefinition = {
  id: 'glob',
  version: '1.0.0',
  name: 'Glob',
  kind: 'tool',
  shortDescription: 'Find project files matching a glob pattern.',
  searchHints: ['file', 'find', 'glob', 'list'],
  loadMode: 'deferred',
  modelSurfaces: ['callable_schema'],
  inputSchema: Type.Object({
    pattern: Type.String({ minLength: 1 }),
    path: Type.Optional(Type.String({ minLength: 1 })),
    include_hidden: Type.Optional(Type.Boolean()),
    max_results: Type.Optional(Type.Integer({ minimum: 1, maximum: 10000 }))
  }, { additionalProperties: false }),
  adapterId: 'core.glob',
  staticEffectScope: 'read_only',
  concurrencyAnalyzerId: 'core.file-search',
  defaultAssignment: 'all_new_agents',
  timeoutMs: 30000,
  outputLimitBytes: 1048576
}

export const executorGrepDefinition: CapabilityDefinition = {
  id: 'grep',
  version: '1.0.0',
  name: 'Grep',
  kind: 'tool',
  shortDescription: 'Search UTF-8 project files for a text or regular expression.',
  searchHints: ['file', 'search', 'grep', 'text'],
  loadMode: 'deferred',
  modelSurfaces: ['callable_schema'],
  inputSchema: Type.Object({
    pattern: Type.String({ minLength: 1 }),
    path: Type.Optional(Type.String({ minLength: 1 })),
    glob: Type.Optional(Type.String({ minLength: 1 })),
    literal: Type.Optional(Type.Boolean()),
    case_sensitive: Type.Optional(Type.Boolean()),
    include_hidden: Type.Optional(Type.Boolean()),
    max_results: Type.Optional(Type.Integer({ minimum: 1, maximum: 10000 })),
    max_bytes_per_file: Type.Optional(Type.Integer({ minimum: 1, maximum: 10485760 }))
  }, { additionalProperties: false }),
  adapterId: 'core.grep',
  staticEffectScope: 'read_only',
  concurrencyAnalyzerId: 'core.file-search',
  defaultAssignment: 'all_new_agents',
  timeoutMs: 30000,
  outputLimitBytes: 2097152
}

export const executorTerminalCommandRunDefinition: CapabilityDefinition = {
  id: 'terminal_command_run',
  version: '1.0.0',
  name: 'Terminal Command Run',
  kind: 'tool',
  shortDescription: 'Run a process with explicit arguments and environment.',
  searchHints: ['process', 'shell', 'command'],
  loadMode: 'deferred',
  modelSurfaces: ['callable_schema'],
  inputSchema: Type.Object({
    command: Type.String({ minLength: 1 }),
    args: Type.Optional(Type.Array(Type.String())),
    cwd: Type.Optional(Type.String({ minLength: 1 })),
    env: Type.Optional(Type.Record(Type.String(), Type.String()))
  }, { additionalProperties: false }),
  adapterId: 'core.terminal-command-run',
  staticEffectScope: 'full',
  concurrencyAnalyzerId: 'core.process',
  defaultAssignment: 'configured',
  timeoutMs: 120000,
  outputLimitBytes: 1048576
}

export const gitRunDefinition: CapabilityDefinition = {
  id: 'git_run',
  version: '1.0.0',
  name: 'Git Run',
  kind: 'tool',
  shortDescription: 'Run a git subcommand (status, diff, log, commit, branch, push, ...) in the project.',
  searchHints: ['git', 'version control', 'commit', 'diff', 'branch'],
  loadMode: 'deferred',
  modelSurfaces: ['callable_schema'],
  inputSchema: Type.Object({
    args: Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: 64 }),
    cwd: Type.Optional(Type.String({ minLength: 1 }))
  }, { additionalProperties: false }),
  adapterId: 'core.git-run',
  staticEffectScope: 'full',
  concurrencyAnalyzerId: 'core.process',
  defaultAssignment: 'configured',
  timeoutMs: 120000,
  outputLimitBytes: 1048576
}

export const internetSearchDefinition: CapabilityDefinition = {
  id: 'internet_search',
  version: '1.0.0',
  name: 'Internet Search',
  kind: 'tool',
  shortDescription: 'Search the public internet for a query and return titles/URLs/snippets.',
  searchHints: ['search', 'web', 'internet', 'lookup'],
  loadMode: 'deferred',
  modelSurfaces: ['callable_schema'],
  inputSchema: Type.Object({
    query: Type.String({ minLength: 1 }),
    max_results: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 }))
  }, { additionalProperties: false }),
  adapterId: 'core.internet-search',
  staticEffectScope: 'read_only',
  concurrencyAnalyzerId: 'core.network',
  defaultAssignment: 'configured',
  timeoutMs: 20000,
  outputLimitBytes: 262144
}

// Human-only convenience: reveals a project folder in the Executor host's own
// native file manager (Finder/Explorer/xdg-open). Not useful to an LLM Tool
// call in an automated workflow, so it defaults to no Agent Assignment; it is
// only invoked via a `CALL-02` Direct Call from the WebUI, which bypasses
// Agent Assignment/Policy entirely (see CONTEXT.md "Direct Call").
export const openInFileManagerDefinition: CapabilityDefinition = {
  id: 'open_in_file_manager',
  version: '1.0.0',
  name: 'Open In File Manager',
  kind: 'tool',
  shortDescription: "Open a folder in the server machine's native file manager (Finder/Explorer).",
  searchHints: ['finder', 'explorer', 'file manager', 'reveal folder'],
  loadMode: 'deferred',
  modelSurfaces: ['callable_schema'],
  inputSchema: Type.Object({ path: Type.Optional(Type.String({ minLength: 1 })) }, { additionalProperties: false }),
  adapterId: 'core.open-in-file-manager',
  staticEffectScope: 'external',
  concurrencyAnalyzerId: 'core.process',
  defaultAssignment: 'none',
  timeoutMs: 10000,
  outputLimitBytes: 4096
}

export class ExecutorFileReadAdapter implements CapabilityAdapter {
  constructor(private readonly executor: ExecutorClient) {}
  async execute(input: AdapterInput, signal: AbortSignal): Promise<AdapterOutput> {
    const result = await this.executor.readFile(input.workspacePaths, String(input.arguments.path), {
      signal,
      timeoutMs: input.capability.timeoutMs
    }, input.fullAccess === true)
    return { text: result.content, ...(result.truncated ? { truncated: true } : {}) }
  }
}

export class ExecutorFileWriteAdapter implements CapabilityAdapter {
  constructor(private readonly executor: ExecutorClient) {}
  async execute(input: AdapterInput, signal: AbortSignal): Promise<AdapterOutput> {
    const result = await this.executor.writeFile(input.workspacePaths, String(input.arguments.path), String(input.arguments.content), {
      signal,
      timeoutMs: input.capability.timeoutMs
    }, input.fullAccess === true)
    return { structured: { path: result.relativePath, bytes: result.bytes } }
  }
}

export class ExecutorEditFileAdapter implements CapabilityAdapter {
  constructor(private readonly executor: ExecutorClient) {}
  async execute(input: AdapterInput, signal: AbortSignal): Promise<AdapterOutput> {
    const result = await this.executor.editFile(
      input.workspacePaths,
      String(input.arguments.path),
      String(input.arguments.old_string),
      String(input.arguments.new_string),
      input.arguments.replace_all === true,
      { signal, timeoutMs: input.capability.timeoutMs },
      input.fullAccess === true
    )
    return { structured: { path: result.relativePath, replacements: result.replacements, bytes: result.bytes } }
  }
}

export class ExecutorGlobAdapter implements CapabilityAdapter {
  constructor(private readonly executor: ExecutorClient) {}
  async execute(input: AdapterInput, signal: AbortSignal): Promise<AdapterOutput> {
    const result = await this.executor.glob(
      input.workspacePaths,
      String(input.arguments.pattern),
      typeof input.arguments.path === 'string' ? input.arguments.path : '.',
      input.arguments.include_hidden === true,
      Number.isSafeInteger(input.arguments.max_results) ? Number(input.arguments.max_results) : 1000,
      { signal, timeoutMs: input.capability.timeoutMs },
      input.fullAccess === true
    )
    return {
      text: result.matches.join('\n'),
      structured: { matches: result.matches, count: result.count, truncated: result.truncated }
    }
  }
}

export class ExecutorGrepAdapter implements CapabilityAdapter {
  constructor(private readonly executor: ExecutorClient) {}
  async execute(input: AdapterInput, signal: AbortSignal): Promise<AdapterOutput> {
    const result = await this.executor.grep({
      workspacePaths: input.workspacePaths,
      pattern: String(input.arguments.pattern),
      path: typeof input.arguments.path === 'string' ? input.arguments.path : '.',
      glob: typeof input.arguments.glob === 'string' ? input.arguments.glob : '',
      includeHidden: input.arguments.include_hidden === true,
      literal: input.arguments.literal === true,
      caseInsensitive: input.arguments.case_sensitive === false,
      maxResults: Number.isSafeInteger(input.arguments.max_results) ? Number(input.arguments.max_results) : 1000,
      maxBytesPerFile: Number.isSafeInteger(input.arguments.max_bytes_per_file) ? Number(input.arguments.max_bytes_per_file) : 1048576,
      fullAccess: input.fullAccess === true,
      signal,
      timeoutMs: input.capability.timeoutMs
    })
    return {
      text: result.matches.map((match) => `${match.path}:${match.line}:${match.text}`).join('\n'),
      structured: { matches: result.matches, count: result.count, truncated: result.truncated }
    }
  }
}

export class ExecutorTerminalCommandRunAdapter implements CapabilityAdapter {
  constructor(
    private readonly executor: ExecutorClient,
    private readonly settings: (() => { readonly timeoutMs: number; readonly outputLimitBytes: number }) | undefined
  ) {}

  async execute(input: AdapterInput, signal: AbortSignal): Promise<AdapterOutput> {
    const settings = this.settings?.() ?? { timeoutMs: input.capability.timeoutMs, outputLimitBytes: input.capability.outputLimitBytes }
    const env = typeof input.arguments.env === 'object' && input.arguments.env !== null
      ? input.arguments.env as Readonly<Record<string, string>>
      : {}
    const result = await this.executor.runCommand({
      workspacePaths: input.workspacePaths,
      command: String(input.arguments.command),
      args: Array.isArray(input.arguments.args) ? input.arguments.args.map(String) : [],
      cwd: typeof input.arguments.cwd === 'string' ? input.arguments.cwd : '.',
      env,
      timeoutMs: settings.timeoutMs,
      outputLimitBytes: settings.outputLimitBytes,
      signal,
      fullAccess: input.fullAccess === true
    })
    return {
      outcome: result.exitCode === 0 && result.signal === '' ? 'success' : 'failed',
      ...(result.exitCode === 0 && result.signal === '' ? {} : { errorCode: 'WORKER_EXIT_NONZERO' as const }),
      text: result.stdout,
      structured: {
        exit_code: result.exitCode,
        signal: result.signal === '' ? null : result.signal,
        stderr: result.stderr,
        duration_ms: result.durationMs,
        stdout_truncated: result.stdoutTruncated,
        stderr_truncated: result.stderrTruncated
      }
    }
  }
}

export class GitRunAdapter implements CapabilityAdapter {
  constructor(private readonly executor: ExecutorClient) {}
  async execute(input: AdapterInput, signal: AbortSignal): Promise<AdapterOutput> {
    const args = Array.isArray(input.arguments.args) ? input.arguments.args.map(String) : []
    const result = await this.executor.gitRun({
      workspacePaths: input.workspacePaths,
      args,
      cwd: typeof input.arguments.cwd === 'string' ? input.arguments.cwd : '.',
      timeoutMs: 120000,
      outputLimitBytes: input.capability.outputLimitBytes,
      signal,
      fullAccess: input.fullAccess === true
    })
    return {
      outcome: result.exitCode === 0 ? 'success' : 'failed',
      ...(result.exitCode === 0 ? {} : { errorCode: 'WORKER_EXIT_NONZERO' as const }),
      text: result.stdout,
      structured: {
        exit_code: result.exitCode,
        stderr: result.stderr,
        duration_ms: result.durationMs,
        stdout_truncated: result.stdoutTruncated,
        stderr_truncated: result.stderrTruncated
      },
      ...(result.stdoutTruncated || result.stderrTruncated ? { truncated: true } : {})
    }
  }
}

export class InternetSearchAdapter implements CapabilityAdapter {
  constructor(private readonly executor: ExecutorClient) {}
  async execute(input: AdapterInput, signal: AbortSignal): Promise<AdapterOutput> {
    const maxResults = Number.isSafeInteger(input.arguments.max_results) ? Number(input.arguments.max_results) : 5
    const result = await this.executor.internetSearch(String(input.arguments.query), maxResults, {
      signal,
      timeoutMs: input.capability.timeoutMs
    })
    return {
      text: result.results.map((item) => `${item.title}\n${item.url}\n${item.snippet}`).join('\n\n'),
      structured: { results: result.results, provider: result.provider }
    }
  }
}

export class ExecutorOpenInFileManagerAdapter implements CapabilityAdapter {
  constructor(private readonly executor: ExecutorClient) {}
  async execute(input: AdapterInput, signal: AbortSignal): Promise<AdapterOutput> {
    const path = typeof input.arguments.path === 'string' ? input.arguments.path : ''
    const result = await this.executor.openInFileManager(
      input.workspacePaths,
      path,
      { signal, timeoutMs: input.capability.timeoutMs },
      input.fullAccess === true
    )
    return { structured: { opened_path: result.openedPath, platform: result.platform } }
  }
}
