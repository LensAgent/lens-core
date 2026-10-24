# Zstd storage format

Status: implemented on `codex/zstd`. The complete Core behavior suite has 364 passing tests; type checking and lint also pass.

Lens stores business bodies and JSON payloads as checksummed zstd frames at compression level 19. SQLite payload columns are `STRICT BLOB`; identifiers, timestamps, states, paths and query metadata remain scalar columns. Compression does not introduce Base64 or a plaintext copy. Small values and previously compressed media may grow because every payload uses the same encoding.

## Database

The database format is identified by `PRAGMA user_version = 1`. Initialization checks the format before executing schema statements. Existing legacy databases and inconsistent payload columns are rejected with `DATABASE_FORMAT_UNSUPPORTED`; they are not migrated or cleared. Use a new data directory for this release and retain the previous directory separately if its history is needed.

The authoritative payload inventory is `PAYLOAD_COLUMNS` in [schema.ts](../../src/store/schema.ts). It covers message and Context bodies, queued messages, model requests/preparation/usage/observations, capability schemas, Call input/continuations/reviews, Results, working Context snapshots, projection decisions, overrides, compaction coverage/focus, Todo, ingress responses, recovery ledgers, cleanup payloads and error messages.

The storage codec uses UTF-8 without modifying text, including a leading BOM. A single database payload is limited to 256 MiB of uncompressed UTF-8 on both write and read. SQL NULL remains distinct from compressed JSON null or empty text. Reads restore the existing logical API shapes. SQL JSON and text expressions use `zstd_decode_text`; SQL JSON mutation re-encodes with `zstd_encode_text`. History search retains its existing substring semantics and scans decoded candidate rows, so compression adds CPU cost to searches.

## Files and logs

Artifacts use `.zst` files. SHA-256, size, range offsets and search offsets describe original bytes. The read pipeline validates a single complete frame, decompresses with bounded window/output consumption, and checks the complete content before returning requested ranges. The explicit frame validator is necessary because some Node zstd decoder versions accept frames missing their final checksum bytes.

Appendable `.zlog` files use this binary layout:

```text
8-byte ASCII magic: LENSZLG1
repeated:
  uint32 little-endian compressed length
  uint32 little-endian original length
  one complete checksummed zstd frame
```

Each block contains at most 4 MiB of original bytes. Records can cross blocks; JSON records are delimited by newline only after decoding. Incomplete final headers or frame bodies are distinct from corrupt complete frames. Readers enforce limits against original bytes. Runtime log queue bounds and retention continue to apply; legacy plaintext logs are rejected before rotation or retention can remove them.

Model audit writers use `.active.zlog`. Each append preserves its write-and-fsync acknowledgement. Closing reblocks the exact logical JSONL stream into larger compression blocks and atomically renames the file to `.zlog`. Cursors use the stable logical segment name, so closing does not change pagination identity. Only active segments may have an incomplete tail; truncated sealed segments fail integrity checks. Existing local hash-chain validation does not provide external anchoring.

EventLog snapshots remain full logical database states. Export decodes BLOB columns to their original scalar representations, then compresses the complete record into binary log blocks. Startup validates the chain incrementally and retains only its final hash; rebuild retains only the final state and re-encodes payloads before binding them into SQLite. An individual decoded EventLog record is limited to 256 MiB on write and read. The optional history-collection helper has a separate bounded decoded total. No Buffer JSON representation or Base64 is used. The existing full-snapshot serialization cost remains.

## Read-only decoding and rebuilding

```sh
pnpm run storage:decode -- artifacts/example.zst decoded-output
pnpm run storage:decode -- runtime/lens.zlog decoded-log
pnpm run storage:rebuild -- --event-log data/lens.events.zlog --output data/restored.db
```

The decoder writes original bytes to stdout when no output file is supplied. An explicit output file must not already exist. Exit code 0 means complete frame decoding, 2 means an incomplete log tail (only complete frames were emitted), and corruption fails with a nonzero exit. Decoding alone does not validate an application's audit hash chain; use the audit reader for that validation. Rebuild accepts the new EventLog format and targets a new-format database.

## Runtime and operational limits

Core uses the native Node zstd APIs available in Node 24. They are currently marked experimental by Node. Compression and SQL decoding are synchronous in the Store boundary; high compression levels can increase write latency. File consumers preserve their existing confirmation and error contracts. Configuration, credentials, user Workspace files, protocol-required image encoding and cursor encoding are outside this persistence codec.

Executor and Launcher use the same binary block layout in independently buildable repositories. Executor's private Git history keeps Git as its container while its before/after and record payloads are zstd blobs. This can reduce Git delta efficiency; measure final pack size rather than assuming the new representation is smaller.

## Measured tradeoffs

These are local synthetic measurements, not production forecasts. The Core corpus contains 24 turns, 48 Context items and 24 Attempts, with 2,243,028 bytes of logical database payload. Node 24.16.0 and zstd 1.5.7 were used; each implementation ran sequentially in three independent processes and the table reports medians. Both databases were checkpointed, vacuumed and closed before size measurement.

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

A separate Executor corpus of 32 similar source versions demonstrated the Git tradeoff: packed history grew from 218,739 B to 419,822 B (1.92 times), while pre-GC loose storage fell from 2,248,348 B to 579,771 B. Zstd payloads prevent Git from finding many original-text deltas. Uniform zstd therefore does not guarantee a smaller final Git pack. This is a known consequence of retaining the Git container and choosing high compression for each payload.
