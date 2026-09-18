# Launcher repository design

> Status: accepted v1 design; implementation not yet complete
>
> Last design review: 2026-09-17
>
> Source: `LensAgent/lens-core`, branch `dev`
>
> This document defines the intended Launcher v1 architecture. It replaces the earlier 2026-09-15 proposal where that proposal conflicts with the decisions below.

## 1. Goal

Lens Launcher is a persistent local GUI management application for running Lens conveniently on a single developer machine.

The first implementation targets **Windows and macOS**.

Launcher manages three separately distributed and independently deployable programs:

- Lens Facet
- Lens Core
- Lens Executor

Launcher v1 exists to make local installation and operation convenient. Its core responsibilities are:

- install and update Facet, Core and Executor independently;
- preflight the external prerequisites required by each component;
- bootstrap the minimum component-owned local connectivity configuration needed for a first installation;
- assist Facet, Core and Executor with their component-owned pairing flows;
- show each component's installed software version and protocol version(s);
- show each component's current working state;
- start, gracefully stop and force-kill each component independently;
- read component-owned configuration to find the configured endpoints;
- provide official graphical editing for selected component-owned configuration;
- report protocol compatibility between adjacent components.

Launcher is not the Harness runtime and does not contain Facet/Core/Executor business logic.

## 2. Project and distribution model

Launcher, Facet, Core and Executor are separate projects with separate repositories, releases and software versions.

Lens uses the MIT license. The repositories are currently private only because the project is in early development; repository privacy is not a product requirement.

Facet, Core and Executor must remain usable without Launcher. Launcher is a convenience application for local single-machine use, not a mandatory runtime or packaging boundary.

The target runtime package names are:

```text
@lensagent/facet
@lensagent/core
@lensagent/executor
```

Each runtime package must expose a real executable entry point, conceptually:

```text
lens-facet
lens-core
lens-executor
```

Launcher does not import or host the three runtime components in-process.

## 3. Process model

Launcher, Facet, Core and Executor are four independent OS processes.

The following are hard requirements:

- Core does not run inside Launcher;
- Facet does not run inside Launcher;
- Executor does not run inside Launcher;
- a component started by Launcher remains alive if Launcher exits or crashes;
- quitting Launcher does not implicitly stop Facet, Core or Executor;
- stopping or crashing one runtime component does not automatically terminate the others.

Launcher itself is persistent while the GUI application is running. It continuously polls and displays component status, but it is not the components' lifetime owner.

### 3.1 No automatic restart

Launcher v1 does not automatically restart a component that exits or becomes unhealthy.

No crash-loop policy, restart backoff or supervision engine is part of v1. Restart remains an explicit user action.

## 4. User-selected installation root

The user chooses the parent installation path. Launcher must not force Lens into `%LOCALAPPDATA%`, `~/Library/Application Support`, or another fixed OS application-data directory.

The top-level layout is:

```text
root_path/
  Lens/
    apps/
      facet/
      core/
      executor/
    launcher/
    ...
```

`root_path/Lens` is the Lens installation root.

Launcher lives under `Lens/launcher`. The three runtime components live under separate `Lens/apps/<component>` roots.

Launcher does not impose a shared config/data layout on the runtime components. Each component continues to own and interpret its own files and relative paths.

## 5. Component working directory

When Launcher starts a component, that component's root directory is used as its process `cwd`:

```text
Facet     cwd = <root_path>/Lens/apps/facet
Core      cwd = <root_path>/Lens/apps/core
Executor  cwd = <root_path>/Lens/apps/executor
```

Launcher never passes through an arbitrary Launcher working directory as the runtime component's effective root.

Relative paths remain component-owned. Launcher does not introduce another path-mapping layer.

## 6. System environment and dependency preflight

Launcher uses the user's existing system environment. It does **not** bundle or manage a private Node.js/npm runtime in v1.

Before **Install**, **Update** or **Start** for a component, Launcher preflights the external prerequisites required by that component.

Examples include:

- Node.js and its required version;
- npm;
- Git when required by the selected component;
- other externally supplied runtimes/tools explicitly required by a component.

The preflight reports missing, outdated or conflicting prerequisites and gives concise manual guidance such as an install, update or uninstall/replace recommendation. It may show a useful command.

Launcher does not automatically install, update or uninstall these system prerequisites.

npm-managed package dependencies are not individually inspected by Launcher; npm and the component own those dependencies.

Component-internal implementation choices are also not Launcher concerns. For example, Core's use of `better-sqlite3` is Core-owned. Launcher only observes whether Core installs, starts and becomes healthy.

## 7. Independent software versions

Launcher, Facet, Core and Executor each have their own independent software version.

Example:

```text
Launcher  0.4.0
Facet     0.8.2
Core      0.11.0
Executor  0.6.4
```

These versions do not need to match.

Each runtime release must expose machine-readable installed metadata sufficient for Launcher to read:

- component identity;
- software version;
- relevant protocol version(s).

The exact metadata field layout is an implementation detail; it may live in package metadata or an equivalent small release manifest.

## 8. Protocol versions

v1 defines exactly two independent integer protocol versions:

```text
Facet <-> Core
facet-core-api

Core <-> Executor
core-executor-rpc
```

Example:

```text
Facet 0.8.2
  facet-core-api = 4

Core 0.11.0
  facet-core-api = 4
  core-executor-rpc = 3

Executor 0.6.4
  core-executor-rpc = 3
```

Launcher reports an adjacent pair as compatible only when the corresponding integer protocol versions are equal.

If an installed adjacent pair has different protocol versions, Launcher shows a compatibility warning and disables `Start` for the affected components until the mismatch is resolved.

v1 does not add:

- protocol SemVer;
- compatibility ranges;
- feature negotiation;
- a global component version triple;
- a compatibility matrix.

This compatibility check belongs to Launcher. The runtime components remain independently deployable and do not gain Launcher-specific compatibility checks merely for this feature.

`runtime_contract_digest` is not a software/protocol compatibility version. Its existing runtime synchronization/metadata role is unchanged and Launcher does not use it as the Facet-Core protocol version.

### 8.1 Executor protocol drift

Core and Executor intentionally maintain separate mirrored copies of `proto/executor.proto`.

For local installations managed by Launcher, Launcher compares the SHA-256 digest of the installed Core and Executor proto files in addition to `core-executor-rpc`.

The v1 rule is:

```text
core-executor-rpc differs
  -> incompatible

core-executor-rpc equal, proto digest differs
  -> protocol-definition drift / broken release

core-executor-rpc equal, proto digest equal
  -> compatible for Launcher v1
```

The proto digest is a Launcher-side release/diagnostic check. It does not require a new runtime compatibility subsystem in Core or Executor.

The published Core and Executor packages therefore need to retain the mirrored proto file, or expose an equivalent exact digest of that file in release metadata.

## 9. Component management UI

Facet, Core and Executor are three peer components in the Launcher GUI.

Each component exposes at least:

```text
Component

Status:            Running / Stopped / Unhealthy / ...
Software version:  ...
Protocol version:  ...

[Update] [Start] [Stop] [Force Kill]
```

The four actions are addressed per component. Launcher never requires the three runtime components to share one software release version. `Start` availability is additionally gated by adjacent protocol compatibility as defined in §8 and §9.2.

### 9.1 Update

`Update` applies to one selected component.

Launcher uses the user's system npm environment to install/update the separately published component package in that component's managed app root.

The following are v1 update invariants:

1. Launcher must confirm that the selected component is stopped before updating it. `Unhealthy` is not equivalent to `Stopped` and does not permit an update.
2. For one component, `Install`, `Update`, `Start` and Launcher-initiated important configuration writes are mutually exclusive operations. Launcher does not run them concurrently against the same component.
3. An update replaces only the component program and its package dependencies. Component-owned configuration and persistent data are preserved, including Core database/artifacts and Executor history/state.
4. A failed update must not be reported as a successful installed version. Launcher exposes a recognizable failed/incomplete installation state and a repair or reinstall path. This installation state is separate from the runtime state model in §14.
5. Completing an update does not implicitly start or restart the component.

After a successful update, Launcher rereads installed metadata and recomputes adjacent protocol compatibility.

The exact npm command shape and file-swap strategy are implementation details and should remain simple while satisfying the invariants above.

Launcher v1 does not need hot-update, automatic restart, multi-version slots or rollback orchestration unless implementation evidence later requires them.

### 9.2 Start

`Start` launches the selected component as a detached process.

Minimum behavior:

1. run dependency preflight;
2. verify the component is installed;
3. recompute relevant installed protocol compatibility and refuse Start when an affected adjacent pair is incompatible;
4. verify the configured component is not already healthy/running;
5. launch the component with `cwd` set to its component root;
6. detach component lifetime from Launcher;
7. poll the configured health endpoint until it becomes healthy or startup fails;
8. update the GUI state.

When protocol incompatibility is already known from installed metadata, the GUI disables the corresponding `Start` control instead of waiting for a failed launch.

The component must not depend on Launcher stdin/stdout/stderr pipes for continued execution.

### 9.3 Stop

`Stop` uses a component-level graceful shutdown control path on both Windows and macOS.

Launcher does not implement its normal GUI Stop action by sending an OS termination signal.

The exact control mechanism may be component-specific internally, for example an HTTP local control route or an Executor RPC, but the Launcher-facing behavior is uniform:

```text
Launcher
  -> request graceful shutdown
  -> component closes its own resources
  -> component exits itself
  -> Launcher polling observes Stopped
```

If graceful Stop fails or times out, Launcher reports the failure and leaves `Force Kill` available.

Launcher must **not** automatically escalate a failed Stop to Force Kill.

### 9.4 Force Kill

`Force Kill` bypasses the component shutdown control path and hard-terminates the selected component process through the OS.

Minimum platform behavior:

- Windows: hard terminate the selected process;
- macOS: hard terminate the selected process (`SIGKILL` or equivalent).

The target PID/process handle exists only in Launcher memory and is never persisted.

v1 targets only the selected Lens process. Process-tree cleanup is not added unless implementation testing proves it necessary.

## 10. Configuration ownership

Each program owns its own persistent configuration:

```text
Facet owns Facet config
Core owns Core config
Executor owns Executor config
Launcher owns Launcher config
```

Launcher does not mirror component settings into Launcher config. There is no second source of truth for component ports, base URLs, Provider settings or other component-owned settings.

Launcher config contains only Launcher-owned settings. The schema should remain small and grow only when Launcher itself needs a setting.

For Launcher-managed local installations, Facet, Core and Executor expose component-owned machine-editable configuration. Executor's target v1 configuration is a component-owned JSON configuration file; its implementation is coordinated in the Executor repository and does not change this Launcher architecture.

### 10.1 First-install connectivity bootstrap

Minimal first-install connectivity bootstrap is part of Launcher v1. It is distinct from the guided setup deferred to v2.

During the first Launcher-managed install/start flow, each component remains responsible for the shape, defaults and initialization rules of its own configuration. Launcher uses the component-provided initial configuration/template when a file is missing, or patches an existing component-owned file, and fills only the local connectivity fields needed for the three programs to find each other.

The Launcher-filled portion is limited to connectivity information such as:

- Facet -> Core base URL;
- Core listen host/port;
- Core -> Executor endpoint/address;
- Executor listen host/port;
- equivalent component endpoint/base-URL fields required by the final Facet/Core/Executor config schemas.

The exact file schemas and field names are coordinated with the Facet/Core/Executor repositories. They remain component contracts, not a new Launcher-owned configuration protocol.

Launcher does not copy these values into Launcher config as a second source of truth. After initialization, it reads the component-owned files like any other configuration consumer.

If a component configuration already exists, Launcher preserves unrelated component-owned fields rather than replacing the file wholesale merely to set connectivity values.

Fields outside this connectivity bootstrap remain component-owned. Each component supplies its own required defaults or initialization behavior; user-supplied product settings such as Provider/model credentials remain outside Launcher v1. The full user-facing guided configuration experience is deferred to v2.

Launcher also assists the local Facet/Core/Executor pairing flow as required by the component-owned pairing mechanisms. Pairing state remains owned by the respective components; Launcher does not introduce a separate pairing database, automatic trust model or second source of truth.

## 11. Official graphical configuration editing

Launcher may directly read and modify component-owned configuration files as an official convenience feature.

Conceptually, this is a schema-aware graphical file editor: the same files could still be modified with Notepad, VS Code or another editor.

The source of truth remains the component-owned file on disk.

v1 may expose selected useful fields rather than every possible component setting. Any supported change is written back to the component's own configuration rather than stored in Launcher.

For pairing configuration, Launcher may expose convenient component-appropriate pairing assistance and editing controls over component-owned state. Launcher does not add a separate Pair API, pairing database, token flow or Launcher-owned approval state merely for this feature.

The detailed pairing mechanics remain owned by the individual components and are coordinated during cross-repository implementation.

Launcher-initiated important configuration writes obey the same per-component operation serialization rule as Install/Update/Start in §9.1.

## 12. Endpoint-first runtime discovery

Launcher does not use continuous whole-system process scanning as its normal discovery mechanism.

It reads each component's own configuration to obtain the configured endpoint/base URL, then probes that configured endpoint.

Normal discovery is:

```text
component config
      -> configured endpoint
      -> health probe
      -> runtime state
```

Launcher manages the configured local instance. A separately launched instance on another endpoint is outside the v1 management model.

### 12.1 No persistent runtime registry

Launcher does not persist transient runtime state such as:

- PID;
- OS process handle;
- current process discovery results;
- current health result;
- temporary start/stop state;
- persistent instance ID used only for Launcher management.

These values exist only in memory and are reconstructed when Launcher runs.

## 13. Component health contract

Each running component exposes a small machine-readable health/identity surface suitable for Launcher polling.

The minimum information Launcher needs is:

- component kind;
- software version;
- relevant protocol version(s);
- process PID;
- working/readiness status.

Equivalent example:

```json
{
  "component": "lens-core",
  "software_version": "0.11.0",
  "protocols": {
    "facet-core-api": 4,
    "core-executor-rpc": 3
  },
  "pid": 18420,
  "status": "ready"
}
```

Facet, Core and Executor may expose this information through the simplest interface appropriate to each component.

No persistent Launcher-specific `instance_id` is required.

### 13.1 Health/Stop management access — open design item

The accessibility and authorization contract for Launcher health/identity polling and graceful `Stop` control is not yet designed.

This must be resolved before the corresponding management surfaces are implemented across Facet, Core and Executor. The later design must define how Launcher is authorized and what availability rules apply when a component's normal business runtime is unhealthy or not ready.

This section records the missing contract only. It intentionally does not choose a transport, authentication mechanism, pairing rule or control-plane design yet.

## 14. Runtime state polling

Launcher periodically polls the configured component endpoints while the GUI is running.

The minimal v1 state model is:

```text
Stopped
Starting
Running
Unhealthy
Port Conflict
```

Interpretation:

- **Running**: the configured endpoint returns valid health information for the expected component;
- **Starting**: Launcher has just launched the component and is waiting for health;
- **Stopped**: health is unavailable and no process owns the configured endpoint;
- **Unhealthy**: the expected Lens component/process is present but its health/readiness check fails or times out;
- **Port Conflict**: another process owns the configured endpoint and is not the expected Lens component.

Exact polling intervals/timeouts are implementation details.

## 15. Endpoint-owner process lookup

OS process lookup is an exception path, not the primary discovery loop.

If the configured endpoint does not return valid component health, Launcher may ask the OS which process owns that listening endpoint.

This is used to distinguish:

- component stopped;
- expected Lens process present but unhealthy;
- configured port occupied by another program.

Before offering or performing a hard termination, Launcher verifies that the owning process corresponds to the expected installed Lens component.

Launcher must never force-kill an unrelated process merely because that process occupies a configured Lens port.

## 16. Platform scope

Launcher v1 targets:

- Windows;
- macOS.

Linux GUI support is not required for v1.

A small platform abstraction may cover the OS-specific operations that actually differ, including:

- detached process launch;
- endpoint-owner process lookup;
- hard process termination;
- executable/path inspection when needed for process verification.

The rest of the management logic should remain platform-independent.

## 17. Facet production runtime requirement

The current Facet WebUI development setup uses Vite development/preview commands and is not yet a final independently managed production process.

For Launcher v1, Facet needs a minimal production host so that it is a real independently startable/stoppable program like Core and Executor.

The production host is also Facet's browser-facing same-origin boundary. The browser loads the WebUI from the Facet host and sends Facet business HTTP/SSE/artifact traffic to that same Facet origin. The Facet host proxies that business traffic to the Core base URL from Facet-owned configuration.

This preserves same-origin browser behavior without requiring Core to host Facet and without putting Launcher in the business request path.

The Facet host therefore needs only the behavior required by Facet itself and Launcher management, such as:

- serve the built Facet WebUI;
- use Facet-owned configuration, including the Core base URL;
- proxy Facet browser business traffic to Core while preserving the required HTTP/SSE/artifact semantics;
- expose Facet's own health/identity metadata;
- support Facet's local graceful shutdown control used by Launcher.

Facet's own health and graceful-shutdown management surfaces are distinct from proxied Core routes so Launcher can unambiguously manage the Facet process itself.

The exact server/proxy framework is an implementation detail and should remain minimal.

## 18. Guided configuration — deferred beyond v1

Launcher should eventually provide a full guided configuration UX, especially for first-run explanations and Provider configuration.

The full guided setup is **not a v1 requirement**. The minimal first-install connectivity bootstrap in §10.1 is a v1 requirement.

For v1:

- Launcher creates or patches the minimum component-owned local connectivity fields described in §10.1;
- Launcher assists the three components with local pairing using component-owned pairing state;
- Launcher may expose schema-aware graphical editing for selected component config fields;
- Launcher does not probe Provider credentials/endpoints/models merely to duplicate Core runtime behavior;
- Provider/runtime correctness remains owned by Core/Facet;
- Launcher may display errors/status already reported by the runtime components.

A v2 guided setup may provide field explanations, presets, configuration validation and step-by-step assistance while still writing the component-owned configuration files rather than storing duplicate configuration in Launcher.

## 19. Explicit v1 non-goals

To keep the first implementation small, v1 does not add:

- a background Launcher OS service;
- automatic component restart;
- crash-loop/backoff supervision;
- persistent PID/runtime registry;
- multi-instance orchestration;
- Launcher-owned copies of component configuration;
- one shared software version for all components;
- protocol version ranges/negotiation;
- Core-hosted Facet merely for Launcher deployment;
- a bundled private Node.js/npm runtime;
- automatic modification of the user's system development environment;
- a complete Provider/setup wizard beyond the minimal first-install connectivity bootstrap in §10.1;
- duplication of Core/Facet/Executor business logic inside Launcher.

## 20. Original blocker review

The original 2026-09-15 launcher draft listed twelve constraints. After review against the current code and the decisions above, their status is:

| ID | Status | Current interpretation |
|---|---|---|
| C1 | **Implementation blocker** | Facet/Core/Executor still need finalized publishable runtime packages with executable entry points and the metadata/files required by Launcher. This is no longer an unresolved architecture question. |
| C2 | Superseded | Launcher does not import or host Core in-process. All four programs are independent processes. |
| C3 | **Resolved** | Launcher starts each component with its own app root as `cwd`; arbitrary Launcher cwd no longer affects component relative paths. |
| C4 | **Partly incorrect as written** | True of the client class, false of the browser. `LensApiClient` accepts a `baseUrl`, but the only construction site passes none, so every request is same-origin and relative. Cross-origin is additionally blocked by Core today: it answers no CORS preflight, while the Facet sends `X-Lens-Client-Kind`, `X-Lens-Browser-Fingerprint` and `X-Lens-Project-Id`, which force one. Same-origin therefore **is** a hard requirement until Core gains CORS, and the Facet host in §17 satisfies it by reverse-proxying `/api` and `/health`. |
| C5 | Removed | Core static-file hosting is not required for Launcher deployment: the Facet host serves its own assets and proxies Core, so the same-origin requirement in C4 is met without Core gaining a static route. |
| C6 | Out of scope | `better-sqlite3` is a Core implementation/dependency concern, not a Launcher architecture concern. |
| C7 | Accepted | Executor remains a separate process/service. Launcher manages it externally like the other runtime components. |
| C8 | **Resolved at design level** | Pairing remains component-owned. Launcher assists local pairing and may edit component-owned pairing configuration; no Launcher-owned Pair control plane or approval database is introduced. Detailed mechanics are coordinated in the component repositories. |
| C9 | **Resolved** | Software versions are independent. Launcher compares integer `facet-core-api` and `core-executor-rpc` versions by strict equality, warns on mismatch and disables Start for the affected components. |
| C10 | **Resolved** | Launcher additionally compares the two installed mirrored `executor.proto` digests and reports equal-version/different-definition drift. |
| C11 | **Resolved** | Before Install/Update/Start, Launcher preflights the selected component's external prerequisites and gives manual remediation guidance without modifying the environment itself. |
| C12 | Deferred from v1 | Full Provider/first-run guided configuration is v2 work. v1 performs only the minimum connectivity and pairing assistance needed to bring up the local three-component installation. |

## 21. Superseded decisions from the original draft

The following original proposal decisions must not be treated as current requirements:

| Original decision | Current status |
|---|---|
| Core `webRoot` serves Facet | Superseded. Facet is an independent process; its production host serves the WebUI and proxies browser business traffic to the configured Core base URL. |
| Facet is only a static `facet-dist` artifact for Core | Superseded. Facet remains independently deployable and needs a minimal production host. |
| Launcher imports Core in-process | Superseded. Core is an independent process. |
| Executor is a Launcher child whose lifetime is managed by the foreground Launcher | Superseded. Executor is independently living. |
| Launcher pins one exact Facet/Core/Executor software-version triple | Superseded. Software versions are independent; Launcher checks protocol versions. |
| State is fixed under `~/.lens` | Superseded. The user selects `root_path`; Lens lives under `root_path/Lens`. |
| Launcher owns pairing state | Superseded. Pairing remains component-owned; Launcher only assists and edits component-owned state where appropriate. |
| `lens doctor` must be the primary diagnostics interface | Superseded for GUI v1. Required dependency preflight and runtime status appear in the GUI; a future CLI is optional. |

The old publishing-source-exposure concern is also not an architectural blocker because Lens is MIT open source. Release hygiene such as sourcemap policy may still be decided by each project independently.

## 22. Remaining v1 implementation prerequisites

The architecture decisions above are sufficient to begin implementation. The remaining blockers are implementation work plus one bounded management-access interface decision rather than a new high-level architecture subsystem:

1. **Publishable component packages**
   - finalize Facet/Core/Executor npm packages and executable entry points;
   - include machine-readable software/protocol metadata required by Launcher.

2. **Component configuration/bootstrap integration**
   - expose component-owned machine-editable configuration plus component-owned initial defaults/templates for the local connectivity fields Launcher initializes/reads;
   - complete the Executor JSON configuration work in the Executor repository;
   - coordinate the minimum first-install connectivity fields and component-owned pairing assistance described in §10.1.

3. **Facet production host**
   - provide the minimal independent Facet runtime described in §17;
   - include the same-origin browser proxy to Core while keeping Facet's own management surfaces distinct.

4. **Health metadata**
   - expose the minimum health/identity fields in Facet/Core/Executor.

5. **Graceful shutdown control and management access**
   - expose a local component shutdown control path suitable for Launcher `Stop`;
   - resolve the health/Stop accessibility and authorization contract recorded in §13.1 before those management surfaces are implemented.

6. **Launcher GUI + platform adapters**
   - implement Windows/macOS GUI management and the small OS-specific process operations;
   - show protocol incompatibility warnings and disable Start for affected components.

7. **Installation/update implementation**
   - use the user's npm environment to install/update each separately published component under its managed app root;
   - enforce the update and same-component operation invariants in §9.1;
   - keep the implementation simple and avoid extra version-management machinery until required.

No additional architecture subsystem is required before v1 implementation starts. The health/Stop management-access contract in §13.1 remains a bounded interface-design item that must be resolved before those management surfaces are implemented.