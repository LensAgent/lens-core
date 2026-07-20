import type {
  CanonicalEvent,
  EventType,
  JsonValue,
} from "../domain/types.js";

export interface CreatedRun {
  runId: string;
  urls: {
    events: string;
    cancel: string;
  };
}

export class CliHttpError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "CliHttpError";
  }
}

export async function createRun(baseUrl: string, task: string): Promise<CreatedRun> {
  const response = await fetch(resolveUrl(baseUrl, "/runs"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ task }),
  });
  if (response.status !== 202) {
    throw await httpError(response, "creating Run");
  }

  const body = await readJson(response, "Run creation response");
  if (
    !isRecord(body) ||
    typeof body.runId !== "string" ||
    !isRecord(body.urls) ||
    typeof body.urls.events !== "string" ||
    typeof body.urls.cancel !== "string"
  ) {
    throw new CliHttpError("Run creation response has an invalid shape.");
  }

  return {
    runId: body.runId,
    urls: {
      events: body.urls.events,
      cancel: body.urls.cancel,
    },
  };
}

export async function cancelRun(baseUrl: string, url: string): Promise<void> {
  const response = await fetch(resolveUrl(baseUrl, url), { method: "POST" });
  if (response.status !== 202) {
    throw await httpError(response, "cancelling Run");
  }
}

export async function* streamRunEvents(
  baseUrl: string,
  url: string,
  expectedRunId: string,
): AsyncGenerator<CanonicalEvent> {
  const response = await fetch(resolveUrl(baseUrl, url), {
    headers: { accept: "text/event-stream" },
  });
  if (!response.ok) {
    throw await httpError(response, "opening SSE stream");
  }
  if (response.body === null) {
    throw new CliHttpError("SSE response did not contain a body.");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let eventId: string | undefined;
  let eventName: string | undefined;
  let dataLines: string[] = [];

  try {
    while (true) {
      const result = await reader.read();
      buffer += decoder.decode(result.value, { stream: !result.done });

      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const rawLine of lines) {
        const event = parseSseLine(rawLine.replace(/\r$/, ""), {
          eventId,
          eventName,
          dataLines,
        });
        eventId = event.eventId;
        eventName = event.eventName;
        dataLines = event.dataLines;

        if (event.completed !== undefined) {
          const canonicalEvent = parseCanonicalEvent(
            event.completed,
            eventId,
            eventName,
            expectedRunId,
          );
          eventId = undefined;
          eventName = undefined;
          dataLines = [];
          yield canonicalEvent;
        }
      }

      if (result.done) {
        const trailingLine = buffer.replace(/\r$/, "");
        if (trailingLine.length > 0) {
          const event = parseSseLine(trailingLine, {
            eventId,
            eventName,
            dataLines,
          });
          eventId = event.eventId;
          eventName = event.eventName;
          dataLines = event.dataLines;
        }
        if (dataLines.length > 0) {
          const canonicalEvent = parseCanonicalEvent(
            dataLines.join("\n"),
            eventId,
            eventName,
            expectedRunId,
          );
          yield canonicalEvent;
        }
        return;
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

interface SseState {
  eventId: string | undefined;
  eventName: string | undefined;
  dataLines: string[];
}

interface ParsedSseLine extends SseState {
  completed?: string;
}

function parseSseLine(line: string, state: SseState): ParsedSseLine {
  if (line.length === 0) {
    const completed = state.dataLines.length > 0 ? state.dataLines.join("\n") : undefined;
    if (completed === undefined) {
      return { ...state, dataLines: [] };
    }
    return {
      ...state,
      completed,
      dataLines: [],
    };
  }
  if (line.startsWith(":")) {
    return state;
  }

  const separator = line.indexOf(":");
  const field = separator < 0 ? line : line.slice(0, separator);
  const value = separator < 0 ? "" : line.slice(separator + 1).replace(/^ /, "");
  switch (field) {
    case "id":
      return { ...state, eventId: value };
    case "event":
      return { ...state, eventName: value };
    case "data":
      return { ...state, dataLines: [...state.dataLines, value] };
    default:
      return state;
  }
}

function parseCanonicalEvent(
  data: string,
  eventId: string | undefined,
  eventName: string | undefined,
  expectedRunId: string,
): CanonicalEvent {
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    throw new CliHttpError("SSE data was not valid JSON.");
  }

  if (
    !isRecord(value) ||
    value.protocolVersion !== "0.1" ||
    typeof value.runId !== "string" ||
    value.runId !== expectedRunId ||
    typeof value.seq !== "number" ||
    !Number.isSafeInteger(value.seq) ||
    value.seq < 1 ||
    typeof value.type !== "string" ||
    !eventTypes.has(value.type as EventType) ||
    !Object.prototype.hasOwnProperty.call(value, "payload")
  ) {
    throw new CliHttpError("SSE data was not a valid Canonical Event.");
  }
  if (eventId !== undefined && eventId !== String(value.seq)) {
    throw new CliHttpError("SSE event id did not match the Canonical Event sequence.");
  }
  if (eventName !== undefined && eventName !== value.type) {
    throw new CliHttpError("SSE event name did not match the Canonical Event type.");
  }

  return {
    protocolVersion: "0.1",
    runId: value.runId,
    seq: value.seq,
    type: value.type as EventType,
    payload: value.payload as JsonValue,
  };
}

async function readJson(response: Response, context: string): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    throw new CliHttpError(`${context} was not valid JSON.`);
  }
}

async function httpError(response: Response, action: string): Promise<CliHttpError> {
  let detail = `${response.status} ${response.statusText}`.trim();
  try {
    const body = await response.text();
    if (body.length > 0) {
      detail = `${detail}: ${shorten(body, 512)}`;
    }
  } catch {
    // Keep the status-only message when an error body cannot be read.
  }
  return new CliHttpError(`Failed while ${action}: ${detail}`);
}

function resolveUrl(baseUrl: string, path: string): string {
  return new URL(path, baseUrl).toString();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function shorten(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : `${value.slice(0, maxLength - 1)}…`;
}

const eventTypes = new Set<EventType>([
  "run.started",
  "model.turn",
  "tool.call",
  "tool.result",
  "harness.error",
  "run.completed",
  "run.cancelled",
  "run.failed",
]);
