export type JsonPrimitive = string | number | boolean | null;

export type JsonValue =
  | JsonPrimitive
  | JsonValue[]
  | { [key: string]: JsonValue };

export type JsonObject = { [key: string]: JsonValue };

export type Draft07Schema = JsonObject;

export interface ToolCall {
  id: string;
  name: string;
  arguments: unknown;
}

export type ModelResult =
  | {
      kind: "turn";
      content: string;
      toolCall?: ToolCall;
    }
  | {
      kind: "invalid";
      code: "MODEL_RESPONSE_INVALID";
      reason: string;
      excerpt?: string;
    }
  | {
      kind: "unavailable";
      code: "MODEL_UNAVAILABLE";
      reason: string;
    };

export interface TranscriptUserEntry {
  role: "user";
  content: string;
}

export interface TranscriptAssistantEntry {
  role: "assistant";
  content: string;
  toolCall?: ToolCall;
}

export interface TranscriptToolEntry {
  role: "tool";
  toolCallId: string;
  name: string;
  ok: boolean;
  content: JsonValue;
  error?: {
    code: string;
    message: string;
  };
}

export interface TranscriptFeedbackEntry {
  role: "harness_feedback";
  code: string;
  message: string;
  details?: JsonValue;
}

export type TranscriptEntry =
  | TranscriptUserEntry
  | TranscriptAssistantEntry
  | TranscriptToolEntry
  | TranscriptFeedbackEntry;

export interface ModelPort {
  complete(
    transcript: readonly TranscriptEntry[],
    signal: AbortSignal,
  ): Promise<ModelResult>;
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Draft07Schema;
  execute(
    args: unknown,
    context: { runId: string; signal: AbortSignal },
  ): Promise<JsonValue>;
}

export type RunStatus = "running" | "completed" | "cancelled" | "failed";

export type EventType =
  | "run.started"
  | "model.turn"
  | "tool.call"
  | "tool.result"
  | "harness.error"
  | "run.completed"
  | "run.cancelled"
  | "run.failed";

export interface UnsequencedEvent {
  type: EventType;
  payload: JsonValue;
}

export interface CanonicalEvent extends UnsequencedEvent {
  protocolVersion: "0.1";
  runId: string;
  seq: number;
}

export interface EventStore {
  createRun(runId: string): void;
  hasRun(runId: string): boolean;
  append(runId: string, event: UnsequencedEvent): CanonicalEvent;
  history(runId: string): readonly CanonicalEvent[];
  subscribe(runId: string, afterSeq?: number): AsyncIterable<CanonicalEvent>;
}

export interface RunSnapshot {
  runId: string;
  task: string;
  status: RunStatus;
}

export interface RunController extends RunSnapshot {
  events: AsyncIterable<CanonicalEvent>;
  cancel(): void;
}
