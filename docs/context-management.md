# Context management

Status: implemented in the working tree on `codex/optimize-context-management`, 2026-09-20. Source and focused tests are authoritative; real-provider summary quality has not been evaluated.

## Full and Working Context

Full Context uses the existing `context_items` and source records. Compaction archives covered items by locking them; it does not delete their content. A checkpoint is inserted at the cutoff, before the retained tail. `context_compactions` records its source revision, covered ContextItem IDs and optional retention focus. Earlier checkpoints retain their own coverage, so provenance can be followed recursively.

Working Context has persistent `working_context_items` keyed by Full Context item ID. Full updates synchronize the live Working items within the same SQLite transaction. Existing Snip content survives appends and restarts; editing a source item refreshes that item's Working copy. A successful Compact rebuilds the Working items from Full, retaining the latest checkpoint, its tail and system-prefix items.

`working_contexts` stores an independent revision/digest plus the composed messages, system prefixes and request frame from preparation. A source mutation invalidates the composed message snapshot until the next preparation; the current Working items and saved prefixes remain durable. Profile prompts, loaded Skills and overrides are reapplied for the target model. Working content is used for both ordinary LLM requests and Compactor input.

Large ordinary Results still follow the separate Result-ingestion rule: over 12000 predicted tokens, save the full body as an Artifact before creating a 2000-head/500-tail preview. Full Context retains that preview and the Artifact reference. Original tool output is retrieved through the Artifact; the Compactor does not automatically expand every Artifact. PTC nested results bypass this ingestion pipeline.

## Snip

All thresholds use the existing `estimateTokens` / `estimateRequest` **expected** estimate.

At 60% of the target model context window, Snip considers Working tool results older than the newest 15 results. A candidate payload over 1500 tokens retains an 800-token head and 400-token tail, plus an omission marker. The Full item is unchanged. Tool/result identity, error fields, Artifact references and source metadata, including cache-prefix annotations, are preserved. An already-snipped item is not repeatedly shortened.

The former byte-based tool budget, generic message Snip, local microcompact and positional context collapse are no longer applied. Existing legacy configuration fields are accepted on load but do not activate these retired strategies.

Preserving cache annotations does not mean Provider cache hints are applied: the existing cache planner still reports `hintsApplied: false`.

## LLM Compact

The default trigger is:

```text
max(contextWindowTokens - 25000, ceil(contextWindowTokens * 0.95))
```

The trigger is checked against the estimated Working request, including the target route's tool schemas. A Model override wins over a Provider override; omitting both uses the formula. Configure an absolute positive token count no greater than the model's context window:

```jsonc
{
  "providers": {
    "openai": {
      // Alongside the existing adapter/options fields:
      "compactionThresholdTokens": 350000,
      "models": {
        "gpt-5": {
          "contextWindowTokens": 400000,
          "compactionThresholdTokens": 380000
        }
      }
    }
  }
}
```

The input limit after output reservation/safety margin remains a hard bound. An oversized request or a Provider context-limit rejection before content starts can trigger emergency Compact earlier. Ordinary completion or truncation of a model answer does not itself activate a checkpoint.

Before asking the Compactor, Core selects the Working source range. It keeps at least the newest 5000 estimated tokens, rounding outward to whole message blocks. An assistant tool-call block and its results stay together, including parallel calls; an incomplete exchange remains in the tail. Fixed system-prefix messages are kept separately. The previous checkpoint participates in the next summary.

The Compactor sees the selected Working messages, including existing Snips, structured tool arguments, and optional retention focus. The selected item IDs still refer to Full Context for checkpoint activation and provenance. There is no silent byte-prefix clipping of the Compactor input. If the complete selected source cannot fit any configured Compactor route, the operation fails without activating a new checkpoint.

Compaction attempts persist Provider-reported input/output token usage, including usage received before a failure or cancellation. If no usage event is received, usage remains null. Compactor model/window configuration is user-controlled; no chunked summarization or compression-benefit gate is applied.

Only a nonblank summary with normal `stop` completion and within the summary output budget can activate. Activation compares the captured Context and Agent revisions inside the transaction. Cancellation or intervening source/state changes reject the candidate. The new checkpoint is then inserted at the cutoff and Working Context is rebuilt. If no compressible prefix remains before the protected tail, explicit Compact reports `COMPACTION_NOT_NEEDED`.

Compact Subagent inheritance uses completed parent history, the same range rule and optional focus. It preserves the tail in the child and records parent Full-source provenance; it does not compact the parent. If all completed history fits in the protected tail, the child inherits it without an unnecessary summary.

## API and tool inputs

Manual Compact requires an idle Agent:

```http
POST /api/v1/agents/{agent_id}/context/compact
```

```json
{"expected_context_revision": 12, "focus": "Preserve failed approaches, exact error messages and pending verification steps."}
```

The `compact` capability now accepts optional `focus`; it invokes the configured Compactor instead of accepting a caller-written summary and ordinal. The cutoff is selected by the 5000-token rule. Compact Subagent creation also accepts `focus` in the HTTP/tool inputs.

Inspection and provenance:

- `GET /api/v1/agents/{agent_id}/context/working`: persisted Working state, items and Full-source IDs.
- Existing Context listing/detail endpoints: Full history, including archived records.
- `GET /api/v1/context/{context_item_id}/sources`: checkpoint coverage and covered Full items. Legacy checkpoints without recorded coverage report `coverage_known: false`.
- Existing Result/Artifact endpoints: original large tool output.

Full-history Fork copies archived records and remaps checkpoint provenance, preserving the active checkpoint and tail. Resetting projection diagnostics does not reset persisted Working Snip content.

## Verification

```powershell
pnpm exec tsx --test scripts/test-context.mjs scripts/test-results.mjs
pnpm run typecheck
pnpm run build
```

The focused tests use real Store/ContextEngine/AgentRuntime components, isolated SQLite databases and simulated model streams. They cover Snip boundaries, metadata preservation, restart/bootstrap, automatic thresholds, complete exchanges, Working-source compaction, checkpoint placement, recursive provenance, Fork, Compact Subagents, failure, cancellation and concurrent edits.
