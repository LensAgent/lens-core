import { afterEach, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import type { ModelPort, ModelResult, ToolDefinition } from "../src/domain/types.js";
import { InMemoryEventStore } from "../src/harness/event-store.js";
import { abortError, ScriptedFakeModel } from "../src/testing/fake-model.js";
import { echoTool } from "../src/tools/echo.js";
import { RunManager } from "../src/server/run-manager.js";
import { createApp } from "../src/transport/http/app.js";
import { ToolRegistry } from "../src/harness/tool-registry.js";

interface TestServer {
  baseUrl: string;
  server: Server;
  runs: RunManager;
}

const openServers: Server[] = [];

afterEach(async () => {
  await Promise.all(openServers.splice(0).map(closeServer));
});

describe("Express HTTP/SSE adapter", () => {
  it("creates a Run, exposes history, and replays it over SSE", async () => {
    const environment = await startTestServer(new ScriptedFakeModel([
      { kind: "turn", content: "finished" },
    ]));

    const createResponse = await fetch(`${environment.baseUrl}/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ task: "hello" }),
    });
    expect(createResponse.status).toBe(202);
    const created = (await createResponse.json()) as {
      runId: string;
      urls: { events: string; history: string; status: string };
    };
    await environment.runs.waitForTerminal(created.runId);

    const statusResponse = await fetch(`${environment.baseUrl}${created.urls.status}`);
    expect(statusResponse.status).toBe(200);
    expect(await statusResponse.json()).toMatchObject({
      runId: created.runId,
      task: "hello",
      status: "completed",
    });

    const historyResponse = await fetch(`${environment.baseUrl}${created.urls.history}`);
    expect(historyResponse.status).toBe(200);
    const history = (await historyResponse.json()) as {
      runId: string;
      events: Array<{ seq: number; type: string }>;
    };
    expect(history.runId).toBe(created.runId);
    expect(history.events.map((event) => event.type)).toEqual([
      "run.started",
      "model.turn",
      "run.completed",
    ]);

    const sseResponse = await fetch(`${environment.baseUrl}${created.urls.events}`);
    expect(sseResponse.status).toBe(200);
    expect(sseResponse.headers.get("content-type")).toContain("text/event-stream");
    const sseBody = await sseResponse.text();
    expect(sseBody).toContain("event: run.started");
    expect(sseBody).toContain("event: model.turn");
    expect(sseBody).toContain("event: run.completed");

    const replayResponse = await fetch(`${environment.baseUrl}${created.urls.events}`, {
      headers: { "Last-Event-ID": "2" },
    });
    const replayBody = await replayResponse.text();
    expect(replayBody).not.toContain("event: run.started");
    expect(replayBody).toContain("event: run.completed");
  });

  it("streams live events to an already connected SSE client", async () => {
    let resolveModel: ((result: ModelResult) => void) | undefined;
    const model: ModelPort = {
      complete: (_transcript, signal) =>
        new Promise<ModelResult>((resolve, reject) => {
          resolveModel = resolve;
          signal.addEventListener("abort", () => reject(abortError()), { once: true });
        }),
    };
    const environment = await startTestServer(model);
    const run = environment.runs.start("live");

    const response = await fetch(`${environment.baseUrl}/runs/${run.runId}/events`);
    expect(response.status).toBe(200);
    expect(resolveModel).toBeDefined();
    resolveModel?.({ kind: "turn", content: "live finished" });

    const body = await response.text();
    expect(body).toContain("event: run.started");
    expect(body).toContain("event: model.turn");
    expect(body).toContain("event: run.completed");
  });

  it("returns structured errors for malformed JSON, invalid cursors, and large bodies", async () => {
    const environment = await startTestServer();

    const invalidJson = await fetch(`${environment.baseUrl}/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{",
    });
    expect(invalidJson.status).toBe(400);
    expect(await invalidJson.json()).toEqual({
      error: { code: "INVALID_JSON", message: "Request body must be valid JSON." },
    });

    const invalidTask = await fetch(`${environment.baseUrl}/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ task: "   " }),
    });
    expect(invalidTask.status).toBe(400);

    const tooLarge = await fetch(`${environment.baseUrl}/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ task: "x".repeat(70 * 1024) }),
    });
    expect(tooLarge.status).toBe(413);
    expect(await tooLarge.json()).toEqual({
      error: {
        code: "REQUEST_BODY_TOO_LARGE",
        message: "Request JSON body must not exceed 64 KiB.",
      },
    });

    const cursorRun = await createRun(environment.baseUrl, "cursor");
    await environment.runs.waitForTerminal(cursorRun.runId);
    const invalidCursor = await fetch(`${environment.baseUrl}/runs/${cursorRun.runId}/events`, {
      headers: { "Last-Event-ID": "not-a-number" },
    });
    expect(invalidCursor.status).toBe(400);
    expect(await invalidCursor.json()).toEqual({
      error: {
        code: "INVALID_CURSOR",
        message: "Last-Event-ID must be a non-negative integer.",
      },
    });
  });

  it("rejects a second active Run and supports cooperative HTTP cancellation", async () => {
    const blockingModel: ModelPort = {
      complete: (_transcript, signal) =>
        new Promise<ModelResult>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(abortError()), { once: true });
        }),
    };
    const environment = await startTestServer(blockingModel);

    const first = await createRun(environment.baseUrl, "first");
    const second = await fetch(`${environment.baseUrl}/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ task: "second" }),
    });
    expect(second.status).toBe(409);
    expect(await second.json()).toEqual({
      error: { code: "ACTIVE_RUN_EXISTS", message: "Another Run is already active." },
    });

    const cancel = await fetch(`${environment.baseUrl}/runs/${first.runId}/cancel`, {
      method: "POST",
    });
    expect(cancel.status).toBe(202);
    await environment.runs.waitForTerminal(first.runId);
    expect(environment.runs.get(first.runId)?.status).toBe("cancelled");
  });

  it("returns 409 when cancelling a terminated Run and 404 for unknown routes", async () => {
    const environment = await startTestServer();
    const run = await createRun(environment.baseUrl, "done");
    await environment.runs.waitForTerminal(run.runId);

    const cancel = await fetch(`${environment.baseUrl}/runs/${run.runId}/cancel`, {
      method: "POST",
    });
    expect(cancel.status).toBe(409);
    expect(await cancel.json()).toEqual({
      error: { code: "RUN_TERMINATED", message: `Run ${run.runId} is already terminated.` },
    });

    const unknownRoute = await fetch(`${environment.baseUrl}/unknown`);
    expect(unknownRoute.status).toBe(404);
    expect(await unknownRoute.json()).toEqual({
      error: { code: "NOT_FOUND", message: "Route was not found." },
    });
  });

  it("recovers from a failing tool through the HTTP-created Run", async () => {
    const failingTool: ToolDefinition = {
      name: "fail",
      description: "Always fails.",
      inputSchema: { type: "object" },
      async execute() {
        throw new Error("expected tool failure");
      },
    };
    const model = new ScriptedFakeModel([
      {
        kind: "turn",
        content: "try tool",
        toolCall: { id: "call-1", name: "fail", arguments: {} },
      },
      { kind: "turn", content: "recovered" },
    ]);
    const environment = await startTestServer(model, [failingTool]);
    const run = await createRun(environment.baseUrl, "recover");
    await environment.runs.waitForTerminal(run.runId);

    const history = environment.runs.events.history(run.runId);
    expect(history.at(-1)?.type).toBe("run.completed");
    expect(history).toContainEqual(
      expect.objectContaining({
        type: "tool.result",
        payload: expect.objectContaining({
          ok: false,
          error: expect.objectContaining({ code: "TOOL_EXECUTION_FAILED" }),
        }),
      }),
    );
  });
});

async function startTestServer(
  model: ModelPort = new ScriptedFakeModel(),
  definitions: readonly ToolDefinition[] = [echoTool],
): Promise<TestServer> {
  const events = new InMemoryEventStore();
  const runs = new RunManager({
    model,
    tools: new ToolRegistry(definitions),
    events,
  });
  const server = createApp({ runs }).listen(0, "127.0.0.1");
  openServers.push(server);

  await new Promise<void>((resolve, reject) => {
    server.once("listening", () => resolve());
    server.once("error", reject);
  });

  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Test server did not expose a TCP address.");
  }

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    server,
    runs,
  };
}

async function createRun(baseUrl: string, task: string): Promise<{ runId: string }> {
  const response = await fetch(`${baseUrl}/runs`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ task }),
  });
  expect(response.status).toBe(202);
  return (await response.json()) as { runId: string };
}

async function closeServer(server: Server): Promise<void> {
  if (!server.listening) {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error === undefined ? resolve() : reject(error)));
  });
}
