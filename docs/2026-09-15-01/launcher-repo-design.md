# Launcher repository design (design material, not current spec)

> Status: proposed, not started
>
> Date: 2026-09-15
>
> Applicable baseline: `lens-core` `cd3ce6b` (branch `feat/continue-front-end-test`), `lens-facet` `fcbdefb`, `lens-remote-executor` `ed2a43f`
>
> This is a design result for one date and one working tree. It is **not the current spec**, and it does not show that any behaviour in it exists in code.
>
> Current entry points: [README](../../README.md), [Level 1 architecture](../architecture/harness-level1-architecture.md)
>
> Document rules: [document lifecycle](../DOCUMENT-LIFECYCLE.md)

## 1. Goal and non-goals

One command that installs and starts the whole Lens Harness on a customer's laptop.

```
npx @lensagent/lens web
```

It installs and starts all three components by default — Facet, Core, Executor — and takes parameters to start a subset or to attach to an Executor that is already running elsewhere.

Non-goals:

- Not another Harness implementation. The launcher holds no business logic: it does not copy Core's state machine and it does not parse Capabilities.
- Not multi-tenant hosting, container orchestration or remote deployment. The target is one person's laptop.
- Not a replacement for `docs/architecture/`. Each component's behaviour contract stays in its own repository.

## 2. Naming Options

| Candidate | For | Against |
|---|---|---|
| **`lens-harness`** | Matches the product name; alongside `lens-core`/`lens-facet`/`lens-remote-executor` it reads as the entry point | Could be misread as the Harness itself, when it is the distribution layer |
| `lens-cli` | Precise, unambiguous | Describes the shape, not the job; wrong the moment a GUI exists |
| `lens-up` | Borrows the `docker compose up` instinct | Ties the repository name to one subcommand |
| `lens-launcher` | Accurate | Long, and the npm package name would not match the repository name |

**Proposed: repository `lens-harness`, npm package `@lensagent/lens`, binary `lens`.**

The package name is what a customer types, and `npx @lensagent/lens web` is shorter and reads better than `@lensagent/lens-cli`. The repository name matches the product, so among four repositories it is obviously the way in.

The `lens` binary collides with the Kubernetes IDE of the same name, but only under `npm i -g`; `npx` is unaffected. If global installs matter, ship `lensh` as an alias — the same shape as `dsh`.

## 3. Constraints read from the code

Each line below was confirmed against the baseline. These are the premises of the design, not assumptions.

| # | Fact | Location | Consequence for the launcher |
|---|---|---|---|
| C1 | All three repositories are `private: true`, with no `bin` and no `exports`/`main` | each `package.json` | **None of them can be installed or referenced today.** Publishing is the first piece of work, not the last |
| C2 | Core already has a programmatic entry, `launchCore({ installRoot, configPath })` | `src/core/host.ts:24`, `src/launch.ts:5` | The launcher can **import** Core rather than spawn it, and pass the port, root and config path explicitly |
| C3 | `installRoot` defaults to `process.cwd()` | `src/core/host.ts:36` | Under `npx` the cwd is wherever the customer happens to be standing. The launcher **must** pass a root, or the database and config scatter |
| C4 | The Facet's API client carries no `baseUrl`; every request is same-origin | `packages/api-client/src/client.ts:27` | The Facet must be served from **Core's own origin**. Otherwise either the client changes or a reverse proxy appears |
| C5 | Core has no static-asset route | all Routes in `src/http/server.ts` | Same-origin cannot be satisfied by configuration; it needs a new capability (see D1) |
| C6 | Core depends on `better-sqlite3`, a native module | `package.json` | Installation depends on Node ABI and prebuilt binaries. This is the main cross-platform failure source |
| C7 | The Executor is a separate gRPC process, needs `git` on PATH, and keeps persistent state | `lens-remote-executor`, Level 1 / 09 | It cannot be hosted in-process. It is the only validation boundary for file and terminal Capabilities |
| C8 | An unknown client is appended to the pair file with `isVerified: false` and then refused; **there is no approval Route** | `src/core/access.ts:88`, `:124` | The first browser a customer opens is guaranteed a 403. Today only hand-editing JSON clears it. The launcher **must** own pairing, or "one command" is not true |
| C9 | Facet and Core handshake on `runtime_contract_digest`; a mismatch produces a resynchronisation loop | Level 3 02 / 07 | The three versions must be locked as a set. A mixed install gives a UI that never connects |
| C10 | `proto/executor.proto` exists separately in Core and in the Executor, with no drift detection | `proto/` in both repositories | The launcher is the only place that can assert both sides agree before anything starts |
| C11 | All three require `engines: node >=24` | each `package.json` | `npx` runs on whatever Node the customer has. A lower version must fail fast with an actionable next step |
| C12 | A missing or misconfigured Provider previously surfaced only as `RUNTIME_FAILED` | this baseline changed it to `MODEL_STREAM_FAILED` plus `error_message` | First run **must** guide credential setup and self-check at startup, rather than letting the customer hit it mid-conversation |

## 4. Decisions

### D1 One origin, one port: give Core a `webRoot`

**Decision.** Add an optional `webRoot` to `LaunchOptions`. When set, Core serves the Facet build from the same Fastify instance, with SPA fallback to `index.html`. The launcher passes the path to `@lensagent/facet-dist`.

**Why.** C4 makes same-origin unavoidable. Of the three ways to get there:

- teach the Facet to work cross-origin — turns a deployment problem into a protocol problem, with CORS and credential forwarding;
- run a reverse proxy inside the launcher — one more hop, one more port, and a second copy of proxy rules that already exist in `apps/webui/vite.config.ts`;
- serve the assets from Core — one port, no proxy, no CORS.

**Cost.** Core gains one optional dependency and one route, active only when `webRoot` is passed. It is the smallest of the three changes and does not affect existing deployments.

### D2 Ship the Facet as a prebuilt artifact

**Decision.** The Facet repository publishes `@lensagent/facet-dist`: the output of `vite build` plus an entry that exports the root path. No Vite and no React toolchain on the customer's machine.

**Why.** Customers want to run it, not build it. The frontend build is the heaviest dependency set of the three, and a build failure is indistinguishable from a runtime failure to the person watching.

### D3 The Executor stays a child process

**Decision.** The launcher spawns the Executor and never hosts it in-process, forwarding only the variables its own environment allowlist permits.

**Why.** C7. It is the sole validation boundary for file, terminal, Git and search Capabilities; sharing a process with Core would make that boundary meaningless.

### D4 Lock the version triple and assert the contract before starting

**Decision.** The launcher depends on the three components at **exact** versions, not ranges: one launcher release is one verified triple. At startup it asserts that Core and the Executor agree on the proto contract version, and refuses to start otherwise, naming both versions.

**Why.** C9 and C10. A mixed install presents as "the UI keeps reconnecting" or "calls fail for no reason" — neither points at versions, so a customer cannot diagnose it. The launcher is the only place that knows all three versions at once.

### D5 State lives in `~/.lens`

**Decision.** `installRoot` defaults to `~/.lens`, honouring `XDG_DATA_HOME` / `LOCALAPPDATA` where they apply. `--data-dir` overrides. Layout in §7.

**Why.** C3. An unpredictable cwd means the customer's data depends on which directory they were in.

### D6 The CLI owns first-run pairing

**Decision.** On first start, the launcher watches the pair file. Once the browser opens, Core appends an `isVerified: false` record; the CLI shows that client's fingerprint in the terminal and asks for confirmation, then sets `isVerified: true`. `--yes` skips the prompt for the first client on this machine.

**Why.** C8. This is the entire difference between "one command and it works" and "you get a 403, now go edit JSON". The approval stays in the terminal rather than happening silently, because the pair file is a device allowlist and an allowlist that admits everything is not one.

**Not doing.** `EXECUTOR_AUTO_VERIFY` is not enabled by default. It bypasses pair verification on the Executor side and suits local debugging only.

### D7 Config and credentials live outside every Workspace, at `0600`

**Decision.** Config defaults to `~/.lens/config/lens.jsonc`, created `0600`. The launcher refuses to add the config directory to a Project as a Workspace.

**Why.** On this baseline it is confirmed that an Agent can `read_file` a config file that sits inside a Workspace, and can read Core's process environment through `terminal_command_run`. Keeping config outside every Workspace is the floor, and `0600` stops other users on the same machine reading it. This is **not** isolation from a malicious Agent on this machine — that needs Core running as a separate OS user, which this document does not design.

### D8 `doctor` is a first-class command

**Decision.** `lens doctor` checks, and gives an actionable fix for, each of: Node version, whether `better-sqlite3` loads, `git` on PATH, ports 4317 and 50051, whether `NODE_EXTRA_CA_CERTS` is needed, Provider endpoint reachability, and one minimal model probe.

**Why.** C12. Before this baseline, five unrelated faults — missing API key, untrusted TLS chain, wrong auth header, unsupported reasoning effort, refused proxy tunnel — all displayed as `RUNTIME_FAILED`. They belong in a startup check, not in the customer's first conversation.

## 5. Commands and parameters

| Command | Does |
|---|---|
| `lens web` | Default. Installs what is missing, starts everything, pairs, opens the browser |
| `lens up` | As `web` without opening a browser (`web` = `up --open`) |
| `lens doctor` | Environment self-check; starts nothing |
| `lens stop` | Stops the processes this launcher manages on this machine |
| `lens config` | Open or validate config; `lens config set-model` guides Provider credentials |
| `lens logs [component]` | Follow logs for the three components |

| Parameter | Default | Notes |
|---|---|---|
| `--only core,facet,executor` | all | Start only the listed components |
| `--executor-endpoint host:port` | spawn locally | Attach to an existing Executor instead of starting one |
| `--port` | `4317` | The shared origin for Core and Facet (D1) |
| `--executor-port` | `50051` | |
| `--data-dir` | `~/.lens` | D5 |
| `--config` | `<data-dir>/config/lens.jsonc` | |
| `--host` | `127.0.0.1` | Binding address. Anything other than loopback requires TLS parameters too |
| `--open` / `--no-open` | on for `web` | |
| `--yes` | off | Auto-approve the first client on this machine (D6) |
| `--version-check` / `--no-version-check` | on | The contract assertion from D4 |

## 6. Startup sequence

1. **Preflight.** Node version (C11), `--data-dir` writable, ports free. Any failure exits immediately with the fix.
2. **Ensure components.** Install whatever is missing at the locked triple (D4). This is the only step that needs the network.
3. **Ensure config.** With none present, generate a `0600` file from a template (D7) and say that no Provider is configured yet.
4. **Start the Executor** (unless `--executor-endpoint`) and wait for its health endpoint.
5. **Assert the contract** between Core and the Executor (D4 / C10).
6. **Start Core** with `installRoot` and `configPath` passed explicitly and `webRoot` pointing at the Facet build (D1 / D5). Poll `/health/ready`.
7. **Open the browser** (for `web`), then run pairing (D6).
8. **Stay in the foreground**, forwarding logs. On `SIGINT`, stop Core then the Executor, honouring each grace period.

The rule for failures: every one names **which component, which check, and what to do next**. The most common failure mode for a three-process launcher is refusing to start without saying which process refused.

## 7. Directory layout

```
~/.lens/
  config/
    lens.jsonc        # 0600, Provider credentials (D7)
    pair.json         # device allowlist (D6)
  data/
    lens.db           # Core's SQLite
    artifacts/
  executor-state/     # the Executor's persistent file history (C7)
  logs/
    core.log  executor.log
  versions.json       # the installed triple (D4)
```

## 8. Publishing and versioning

### 8.1 Three independent switches

`private` and "public repository" are separate things, and are easily read as one:

| Switch | Controls | Required for `npx` to work? |
|---|---|---|
| `"private": true` in `package.json` | **an npm publish guard only**, nothing to do with GitHub | must be removed |
| GitHub repository visibility | source, history, issues, branches | **not required — can stay private** |
| npm package access (`public` / `restricted`) | who can install | must be `public` |

**The repositories can stay private; only the npm packages have to be public.** Removing `private: true` does not publish a repository.

The converse does not hold. Scoped packages default to `restricted`, which needs a paid npm organisation *and* an auth token for `@lensagent` on every customer's machine — which is the end of the one-command story. GitHub Packages does not help: its npm registry requires authentication even for public packages.

### 8.2 What publishing exposes

A public npm package contains readable JS, so it matters what is being protected:

- **History, issues, branches, unreleased work** — repository visibility covers this. Keep them private.
- **The implementation itself** — publishing exposes it, whatever the repository's visibility.

On this baseline the exposure is larger than it looks. `apps/webui/vite.config.ts:19` sets `sourcemap: true`, and the emitted maps carry `sourcesContent`: measured here, **183 embedded source files, 63 of them `.ts`/`.tsx`**. Publishing `facet-dist` as it stands puts the complete frontend source, comments included, inside the tarball. Strip `.map` from the published artifact and keep it in CI for debugging, or accept this knowingly.

### 8.3 Two shapes

| Shape | Public surface | Cost |
|---|---|---|
| **A. Four public packages** (listed below) | 4 | The version triple has to be locked and asserted per D4 |
| **B. One public package** — the three components' build output bundled into `@lensagent/lens` | 1 | Larger tarball; components cannot be installed separately; a remote Executor still needs `@lensagent/executor` published |

Shape B removes the D4 problem by construction: there is one set of artifacts inside the package, so there is no triple left to mismatch. In both shapes `better-sqlite3` still resolves from npm (C6), because native code cannot be pre-bundled.

Packages for shape A. Prerequisite (C1): all three repositories drop `private`, add `exports`/`files`, and move into the `@lensagent` npm scope.

- `@lensagent/core` — library, exports `launch`, supports `webRoot` (D1).
- `@lensagent/facet-dist` — static artifact only (D2).
- `@lensagent/executor` — executable package with a `bin` (D3).
- `@lensagent/lens` — the launcher, pinning the three above exactly (D4).

The launcher's version is the product version. The components' own versions are invisible to customers and appear only in `versions.json` and `lens doctor` output.

`better-sqlite3` (C6) needs prebuilt binaries covering the Node versions customers run. When one is missing the fallback is a source build, which needs a toolchain — so it belongs in `doctor` as an explicit check rather than as a node-gyp error halfway through `npx`.

## 9. Risks and open questions

| Risk | Detail | Mitigation |
|---|---|---|
| Native module install fails | C6. The main failure source across Node versions and platforms | Prebuild matrix plus an explicit `doctor` check; evaluate a pure-JS SQLite or `node:sqlite` if it persists |
| Provider setup is a cliff | C12. The customer gets a UI with no usable model | `lens config set-model` guidance plus the minimal model probe in `doctor` |
| Contract drift | C9 / C10. Presents as "it keeps reconnecting" | Exact pinning per D4 plus the pre-start assertion |
| Credentials readable by an Agent | Confirmed reachable through `read_file` and by reading the process environment | D7 is the floor. Full isolation needs Core under a separate OS user, which this document does not design |
| Publishing exposes the implementation | §8.2. Repositories can be private, but a public package's JS is readable, and today the sourcemaps embed 183 original files | Strip `.map` from published artifacts; if the implementation must stay closed, take shape B and accept that the one package is still readable |
| Windows first-run | v1 claims Windows 11 x64, but every sequence here has only been exercised on macOS | Run a full install on Windows and Linux before implementation is called done |
| Stale `npx` cache | Customers may run an old version | Print the resolved version at startup; document `npx @lensagent/lens@latest` |

## 10. Phasing

| Phase | Work | Done when |
|---|---|---|
| P0 | Make the three repositories publishable: drop `private`, add `exports`/`bin`/`files` (C1) | All three install from a local registry and can be referenced |
| P1 | `webRoot` in Core (D1); `facet-dist` from the Facet (D2) | One port serves both the UI and the API, with no proxy |
| P2 | Launcher skeleton: `up`, process orchestration, health gating, shutdown (D3 / D5) | `lens up` starts all three on a clean machine |
| P3 | First run: config generation, pairing, `web` opening a browser (D6 / D7) | One command from a clean machine to a usable UI |
| P4 | `doctor` and the version assertion (D4 / D8) | Each of the five known faults is named |
| P5 | Parameterisation: `--only`, `--executor-endpoint`, ports, `--host` with TLS | Remote Executor and partial starts both work |
| P6 | Cross-platform acceptance: Windows 11 x64, Linux x64, darwin arm64/x64 | One full install-to-conversation run per platform |

P0 and P1 are hard prerequisites: until they are done the launcher cannot reference any component, and cannot put the UI and the API on one origin.
