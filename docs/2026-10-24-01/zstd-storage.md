# Zstd storage format

Status: implemented on `codex/zstd`. Updated on 2026-10-25 for idle-based hot/cold storage. The complete Core behavior suite has 383 passing tests.

Foreground writes store business bodies and JSON without compression. After 30 minutes of inactivity, bounded background maintenance converts payloads to checksummed zstd at level 19 using native asynchronous APIs. SQLite payload columns are `STRICT ANY`, constrained to TEXT (hot) or BLOB (cold). Identifiers, timestamps, states and query metadata remain scalar columns. Each payload has one persisted representation, without Base64. Small values and previously compressed media may grow after cooling.

## Database

The database format is identified by `PRAGMA user_version = 2`. Initialization checks the format before executing schema statements. Existing legacy databases and inconsistent payload columns are rejected with `DATABASE_FORMAT_UNSUPPORTED`; they are not migrated or cleared. Use a new data directory for this release and retain the previous directory separately if its history is needed.

The authoritative payload inventory is `PAYLOAD_COLUMNS` in [schema.ts](../../src/store/schema.ts). It covers message and Context bodies, queued messages, model requests/preparation/usage/observations, capability schemas, Call input/continuations/reviews, Results, working Context snapshots, projection decisions, overrides, compaction coverage/focus, Todo, ingress responses, recovery ledgers, cleanup payloads and error messages.

New databases enable `auto_vacuum=INCREMENTAL` before creating tables. Maintenance reclaims at most 64 pages per batch and uses PASSIVE WAL checkpoints; active readers can delay physical reclamation until a later pass. Full foreground VACUUM is not used. Databases without the required format/reclamation setting are rejected before modification. The 30-minute duration is an eligibility threshold: periodic checks and queued work can delay conversion. Timer-driven batches continue asynchronously while making progress, yielding between batches; manually requested maintenance performs one bounded batch.

The storage codec uses UTF-8 without modifying text, including a leading BOM. A single database payload is limited to 256 MiB of uncompressed UTF-8 on both write and read. SQL NULL remains distinct from JSON null or empty text in both representations. Reads restore the existing logical API shapes. SQL JSON and text expressions use `zstd_decode_text`; SQL JSON mutation writes hot text with `zstd_encode_text`. History search retains its existing substring semantics and scans decoded candidate rows, so cold searches still incur decompression cost. Task access resets that task's idle clock and queues bounded asynchronous warming. Taskless state uses its project scope; summary listing does not touch every task. Restart grants hot data a fresh idle period and does not eagerly warm cold data. Maintenance changes no logical revisions or events, and checks activity generation, scope and expected stored value before replacement. New rows, including forks copied from cold history, are hot. Each database pass handles at most 32 fields and an 8 MiB budget (one field may use its existing 256 MiB limit).

## Files and logs

Artifacts use stable `.blob` paths with a 16-byte header: ASCII `LENSOBJ2`, uint32 little-endian encoding (0 raw, 1 zstd), and uint32 original length. The payload is raw bytes or a complete zstd frame. SHA-256, size, range offsets and search offsets describe original bytes. Readers keep a single file descriptor across header and payload, validate cold frames, enforce bounded window/output consumption, and check the complete content before returning requested ranges. Access queues cold objects for raw warming during the next maintenance pass. Original Artifact content remains limited to 64 MiB. The explicit frame validator is necessary because some Node zstd decoder versions accept frames missing their final checksum bytes.

Appendable `.zlog` files use this binary layout:

```text
8-byte ASCII magic: LENSZLG2
repeated:
  uint32 little-endian stored length
  uint32 little-endian original length
  uint32 little-endian encoding (0 raw, 1 zstd)
  raw bytes or one complete checksummed zstd frame
```

Each block contains at most 4 MiB of original bytes. Records can cross blocks; JSON records are delimited by newline only after decoding. Incomplete final headers or frame bodies are distinct from corrupt complete frames. Readers enforce limits against original bytes. Runtime log queue bounds and retention continue to apply; legacy plaintext logs are rejected before rotation or retention can remove them.

Model audit writers use `.active.zlog`. Each append preserves its write-and-fsync acknowledgement. Closing atomically renames the file to `.zlog` without compression. Idle background cooling reblocks the exact logical JSONL stream into larger compression blocks. Cursors use the stable logical segment name, so closing does not change pagination identity. Only active segments may have an incomplete tail; truncated sealed segments fail integrity checks. Existing local hash-chain validation does not provide external anchoring.

New process-owned audit names include `.p<PID>.active.zlog`. A shared directory never permits maintenance to replace another live process's active file. Foreign active files are eligible only when their recorded owner is confirmed gone; unknown owners and permission-denied process checks are skipped conservatively. Active access or shutdown cancels obsolete conversion between bounded chunks and keeps the original file.

EventLog snapshots remain full logical database states. Export decodes BLOB columns to their original scalar representations, then writes the complete record into raw binary log blocks for later cooling. Startup validates the chain incrementally and retains only its final hash; rebuild retains only the final state and re-encodes payloads before binding them into SQLite. An individual decoded EventLog record is limited to 256 MiB on write and read. The optional history-collection helper has a separate bounded decoded total. No Buffer JSON representation or Base64 is used. The existing full-snapshot serialization cost remains.

## Read-only decoding and rebuilding

```sh
pnpm run storage:decode -- artifacts/example.blob decoded-output
pnpm run storage:decode -- runtime/lens.zlog decoded-log
pnpm run storage:rebuild -- --event-log data/lens.events.zlog --output data/restored.db
```

The decoder writes original bytes to stdout when no output file is supplied. An explicit output file must not already exist. Exit code 0 means complete frame decoding, 2 means an incomplete log tail (only complete frames were emitted), and corruption fails with a nonzero exit. Decoding alone does not validate an application's audit hash chain; use the audit reader for that validation. Rebuild accepts the new EventLog format and targets a new-format database.

## Runtime and operational limits

Core uses the native Node zstd APIs available in Node 24. They are currently marked experimental by Node. Foreground hot writes perform no compression. Background compression runs through asynchronous native zstd; first cold database reads and cold log queries may still synchronously decode bounded values/blocks. Compression continues to consume CPU and I/O, so latency isolation is not a guarantee of zero impact under contention. File consumers preserve their existing confirmation and error contracts. Configuration, credentials, user Workspace files, protocol-required image encoding and cursor encoding are outside this persistence codec.

Executor and Launcher use the same binary block layout in independently buildable repositories. Executor history uses original Git blobs and native Git pack/delta; it is excluded from application zstd. Core file maintenance checks once per minute and serializes compression, retaining at most bounded input/output chunks. Publication checks in-flight readers/writers, activity generation and file identity before a short synchronous replacement. Deleted or newly modified files cannot receive stale results. A damaged candidate is reported while other candidates can progress. Maintenance runs only while its owning process runs; process shutdown does not force cooling. Launcher collectors seal idle output and keep collecting into a new segment; the GUI also maintains sealed logs from previous launches.

## Measured tradeoffs

The 2026-10-25 follow-up repeated the same deterministic corpus in three independent processes per implementation. Foreground medians are:

| Measurement | Native baseline | Eager zstd | Current hot writes |
| --- | ---: | ---: | ---: |
| Request snapshot write | 1.472 ms | 32.913 ms | 1.590 ms |
| Six EventLog appends with fsync | 79.065 ms | 640.361 ms | 78.398 ms |
| Artifact save | 8.258 ms | 76.802 ms | 4.510 ms |
| 24 audit appends | 59.014 ms | 85.225 ms | 63.206 ms |

Background cooling converted 313 database fields in 10 batches, taking a median 6.126 seconds including between-batch measurement queries. Logical payload storage fell from 2,243,028 B to 243,859 B. These three-round measurements preceded the incremental-reclamation follow-up; checkpoint/VACUUM/close was used only to normalize the measured database size, from 2,846,720 B hot to 741,376 B cold. A separate final reclamation probe used no full VACUUM: 23 explicitly driven bounded maintenance batches reduced a 6,418,432 B hot database to 417,792 B in 329.4 ms, without changing logical state or revisions. The initial hot-file measurement used one TRUNCATE checkpoint; maintenance used only PASSIVE checkpoints. A first cold task-message read after restart took 0.762 ms against 0.303 ms native and 0.399 ms eager zstd; subsequent warming is asynchronous. No claim is made that first cold access is as fast as hot access.

The following table describes the earlier eager-zstd implementation, before the hot/cold follow-up. It is retained to show why compression was removed from foreground writes. These are local synthetic measurements, not production forecasts. The Core corpus contains 24 turns, 48 Context items and 24 Attempts, with 2,243,028 bytes of logical database payload. Node 24.16.0 and zstd 1.5.7 were used; each implementation ran sequentially in three independent processes and the table reports medians. Both databases were checkpointed, vacuumed and closed before size measurement.

| Measurement | Previous format | Zstd format |
| --- | ---: | ---: |
| SQLite file | 2,842,624 B | 737,280 B |
| Six full-state EventLog records | 6,556,645 B | 104,992 B |
| Artifact, original size 861,192 B | gzip 79,312 B | 11,043 B |
| Request snapshot write | 1.417 ms | 32.546 ms |
| History substring search | 0.449 ms | 1.523 ms |
| Six EventLog appends with fsync | 79.695 ms | 603.319 ms |
| EventLog startup verification | 45.501 ms | 45.619 ms |
| CLI rebuild, including process startup | 293.717 ms | 1,141.715 ms |

Reads use warm caches. Request writes include digest calculation, SQLite writes and returned DTO decoding. EventLog was measured separately from the database write loop using six real, increasing logical snapshots. Every rebuilt logical state matched its source exactly.

The earlier extra-zstd Git experiment on 32 similar source versions demonstrated the Git tradeoff: packed history grew from 218,739 B to 419,822 B (1.92 times), while pre-GC loose storage fell from 2,248,348 B to 579,771 B. Zstd payloads prevent Git from finding many original-text deltas. Uniform zstd therefore does not guarantee a smaller final Git pack. That extra encoding has now been removed. Repeating the native-Git experiment produced a 218,464 B pack against a 219,215 B native baseline.
