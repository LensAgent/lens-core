import { describe, expect, it } from "vitest";
import type {
  ModelPort,
  ModelResult,
  ToolDefinition,
  TranscriptEntry,
} from "../src/domain/types.js";
import { InMemoryEventStore } from "../src/harness/event-store.js";
import { Harness } from "../src/harness/harness.js";
import { ToolRegistry } from "../src/harness/tool-registry.js";
import { RunManager } from "../src/server/run-manager.js";
import { abortError, ScriptedFakeModel } from "../src/testing/fake-model.js";
import { echoTool } from "../src/tools/echo.js";

describe("Harness", () => {
  it("completes when the model does not request a tool", async () => {
    const model = new ScriptedFakeModel([
      { kind: "turn", content: "finished" },
    ]);
    const { harness, events } = createHarness(model);

    const outcome = await execute(harness, events, "run-1", "hello", new AbortController().signal);

    expect(outcome).toEqual({ status: "completed" });
    expect(eventTypes(events)).toEqual([
      "run.started",
      "model.turn",
      "run.completed",
    ]);
  });

  it("executes echo and feeds the result into the next model turn", async () => {
    const model = new ScriptedFakeModel([
      {
        kind: "turn",
        content: "calling echo",
        toolCall: { id: "call-1", name: "echo", arguments: { value: "hello" } },
      },
      (transcript) => {
        expect(lastEntry(transcript)?.role).toBe("tool");
        return { kind: "turn", content: "finished" };
      },
    ]);
    const { harness, events } = createHarness(model);

    const outcome = await execute(harness, events, "run-2", "hello", new AbortController().signal);

    expect(outcome).toEqual({ status: "completed" });
    expect(eventTypes(events, "run-2")).toEqual([
      "run.started",
      "model.turn",
      "tool.call",
      "tool.result",
      "model.turn",
      "run.completed",
    ]);
    expect(events.history("run-2")[3]?.payload).toMatchObject({
      ok: true,
      result: { value: "hello" },
    });
  });

  it.each([
    {
      name: "unknown tool",
      call: { id: "call-unknown", name: "missing", arguments: {} },
      code: "TOOL_NOT_FOUND",
    },
    {
      name: "invalid arguments",
      call: { id: "call-invalid", name: "echo", arguments: {} },
      code: "TOOL_ARGUMENTS_INVALID",
    },
  ])("feeds $name back to the model and continues", async ({ call, code }) => {
    const model = new ScriptedFakeModel([
      { kind: "turn", content: "retry", toolCall: call },
      (transcript) => {
        expect(transcript.some((entry) => entry.role === "harness_feedback")).toBe(true);
        return { kind: "turn", content: "recovered" };
      },
    ]);
    const { harness, events } = createHarness(model);

    const outcome = await execute(
      harness,
      events,
      `run-${code}`,
      "recover",
      new AbortController().signal,
    );

    expect(outcome).toEqual({ status: "completed" });
    expect(events.history(`run-${code}`)).toContainEqual(
      expect.objectContaining({
        type: "harness.error",
        payload: expect.objectContaining({ code }),
      }),
    );
    expect(eventTypes(events, `run-${code}`).at(-1)).toBe("run.completed");
  });

  it("turns tool exceptions into failed tool results and continues", async () => {
    const failingTool: ToolDefinition = {
      name: "fail",
      description: "Always fails.",
      inputSchema: { type: "object" },
      async execute() {
        throw new Error("tool exploded");
      },
    };
    const model = new ScriptedFakeModel([
      {
        kind: "turn",
        content: "call failing tool",
        toolCall: { id: "call-fail", name: "fail", arguments: {} },
      },
      (transcript) => {
        expect(lastEntry(transcript)).toMatchObject({ role: "tool", ok: false });
        return { kind: "turn", content: "recovered" };
      },
    ]);
    const { harness, events } = createHarness(model, [failingTool]);

    const outcome = await execute(harness, events, "run-fail", "recover", new AbortController().signal);

    expect(outcome).toEqual({ status: "completed" });
    expect(events.history("run-fail")).toContainEqual(
      expect.objectContaining({
        type: "tool.result",
        payload: expect.objectContaining({
          ok: false,
          error: expect.objectContaining({ code: "TOOL_EXECUTION_FAILED" }),
        }),
      }),
    );
  });

  it("turns an unserializable tool result into a failed tool result", async () => {
    const cyclic: { self?: unknown } = {};
    cyclic.self = cyclic;
    const badTool: ToolDefinition = {
      name: "bad-result",
      description: "Returns a cyclic value.",
      inputSchema: { type: "object" },
      async execute() {
        return cyclic as never;
      },
    };
    const model = new ScriptedFakeModel([
      {
        kind: "turn",
        content: "call bad tool",
        toolCall: { id: "call-bad", name: "bad-result", arguments: {} },
      },
      { kind: "turn", content: "recovered" },
    ]);
    const { harness, events } = createHarness(model, [badTool]);

    const outcome = await execute(harness, events, "run-bad", "recover", new AbortController().signal);

    expect(outcome).toEqual({ status: "completed" });
    expect(events.history("run-bad")).toContainEqual(
      expect.objectContaining({
        type: "tool.result",
        payload: expect.objectContaining({
          ok: false,
          error: expect.objectContaining({ code: "TOOL_RESULT_NOT_SERIALIZABLE" }),
        }),
      }),
    );
  });

  it("feeds malformed model output back and continues", async () => {
    const model = new ScriptedFakeModel([
      { kind: "unexpected", data: "bad" } as unknown as ModelResult,
      (transcript) => {
        expect(transcript.at(-1)?.role).toBe("harness_feedback");
        return { kind: "turn", content: "recovered" };
      },
    ]);
    const { harness, events } = createHarness(model);

    const outcome = await execute(harness, events, "run-invalid", "recover", new AbortController().signal);

    expect(outcome).toEqual({ status: "completed" });
    expect(events.history("run-invalid")).toContainEqual(
      expect.objectContaining({
        type: "harness.error",
        payload: expect.objectContaining({
          code: "MODEL_RESPONSE_INVALID",
          recoverable: true,
          details: expect.objectContaining({
            excerpt: JSON.stringify({ kind: "unexpected", data: "bad" }),
          }),
        }),
      }),
    );
  });

  it("bounds an invalid model excerpt before feeding it back", async () => {
    const excerpt = "x".repeat(300);
    const model = new ScriptedFakeModel([
      {
        kind: "invalid",
        code: "MODEL_RESPONSE_INVALID",
        reason: "provider returned an invalid response",
        excerpt,
      },
      (transcript) => {
        expect(lastEntry(transcript)?.role).toBe("harness_feedback");
        return { kind: "turn", content: "recovered" };
      },
    ]);
    const { harness, events } = createHarness(model);

    const outcome = await execute(
      harness,
      events,
      "run-invalid-excerpt",
      "recover",
      new AbortController().signal,
    );

    expect(outcome).toEqual({ status: "completed" });
    expect(events.history("run-invalid-excerpt")).toContainEqual(
      expect.objectContaining({
        type: "harness.error",
        payload: expect.objectContaining({
          details: expect.objectContaining({
            excerpt: `${"x".repeat(255)}…`,
          }),
        }),
      }),
    );
  });

  it("turns a model parser exception into feedback instead of aborting", async () => {
    const brokenResult = new Proxy(
      {},
      {
        get(_target, property) {
          if (property === "kind") {
            throw new Error("broken model object");
          }
          return undefined;
        },
      },
    ) as unknown as ModelResult;
    const model = new ScriptedFakeModel([
      brokenResult,
      { kind: "turn", content: "recovered" },
    ]);
    const { harness, events } = createHarness(model);

    const outcome = await execute(
      harness,
      events,
      "run-parser-error",
      "recover",
      new AbortController().signal,
    );

    expect(outcome).toEqual({ status: "completed" });
    expect(events.history("run-parser-error")).toContainEqual(
      expect.objectContaining({
        type: "harness.error",
        payload: expect.objectContaining({ code: "MODEL_RESPONSE_INVALID" }),
      }),
    );
  });

  it("fails without another model turn when the model is unavailable", async () => {
    const model = new ScriptedFakeModel([
      { kind: "unavailable", code: "MODEL_UNAVAILABLE", reason: "provider offline" },
    ]);
    const { harness, events } = createHarness(model);

    const outcome = await execute(harness, events, "run-unavailable", "hello", new AbortController().signal);

    expect(outcome).toEqual({ status: "failed", reason: "provider offline" });
    expect(eventTypes(events, "run-unavailable")).toEqual([
      "run.started",
      "harness.error",
      "run.failed",
    ]);
    expect(model.calls).toHaveLength(1);
  });

  it("cooperatively cancels while the model is waiting", async () => {
    const model: ModelPort = {
      complete: (_transcript, signal) =>
        new Promise((_, reject) => {
          signal.addEventListener("abort", () => reject(abortError()), { once: true });
        }),
    };
    const { harness, events } = createHarness(model);
    const controller = new AbortController();
    events.createRun("run-cancel");
    const promise = harness.execute("run-cancel", "wait", controller.signal);
    controller.abort();

    const outcome = await promise;

    expect(outcome).toEqual({ status: "cancelled" });
    expect(eventTypes(events, "run-cancel")).toEqual(["run.started", "run.cancelled"]);
  });

  it("exposes a lazy RunController event stream", async () => {
    const events = new InMemoryEventStore();
    const runs = new RunManager({
      model: new ScriptedFakeModel([{ kind: "turn", content: "done" }]),
      tools: new ToolRegistry([echoTool]),
      events,
      idFactory: () => "run-controller",
    });

    const controller = runs.start("hello");
    await runs.waitForTerminal(controller.runId);
    const received: string[] = [];
    for await (const event of controller.events) {
      received.push(event.type);
    }

    expect(received).toEqual(["run.started", "model.turn", "run.completed"]);
  });
});

function createHarness(
  model: ModelPort,
  definitions: readonly ToolDefinition[] = [echoTool],
): { harness: Harness; events: InMemoryEventStore } {
  const events = new InMemoryEventStore();
  const tools = new ToolRegistry(definitions);
  const harness = new Harness(model, tools, events);
  return { harness, events };
}

async function execute(
  harness: Harness,
  events: InMemoryEventStore,
  runId: string,
  task: string,
  signal: AbortSignal,
) {
  events.createRun(runId);
  return harness.execute(runId, task, signal);
}

function eventTypes(events: InMemoryEventStore, runId = "run-1"): string[] {
  return events.history(runId).map((event) => event.type);
}

function lastEntry(transcript: readonly TranscriptEntry[]): TranscriptEntry | undefined {
  return transcript.at(-1);
}
