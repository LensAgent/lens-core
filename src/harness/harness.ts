import type {
  EventStore,
  JsonObject,
  JsonValue,
  ModelPort,
  ModelResult,
  ToolCall,
  TranscriptAssistantEntry,
  TranscriptEntry,
  TranscriptToolEntry,
} from "../domain/types.js";
import {
  isAbortError,
  limitText,
  safeErrorMessage,
  safeExcerpt,
  toJsonValue,
  type HarnessErrorCode,
} from "./errors.js";
import { ToolRegistry } from "./tool-registry.js";

export type RunOutcome =
  | { status: "completed" }
  | { status: "cancelled" }
  | { status: "failed"; reason: string };

export class Harness {
  private readonly model: ModelPort;
  private readonly tools: ToolRegistry;
  private readonly events: EventStore;

  public constructor(
    model: ModelPort,
    tools: ToolRegistry,
    events: EventStore,
  ) {
    this.model = model;
    this.tools = tools;
    this.events = events;
  }

  public async execute(
    runId: string,
    task: string,
    signal: AbortSignal,
  ): Promise<RunOutcome> {
    const transcript: TranscriptEntry[] = [{ role: "user", content: task }];
    let terminalEmitted = false;

    const finishCompleted = (): RunOutcome => {
      if (!terminalEmitted) {
        terminalEmitted = true;
        this.events.append(runId, {
          type: "run.completed",
          payload: { status: "completed" },
        });
      }
      return { status: "completed" };
    };

    const finishCancelled = (): RunOutcome => {
      if (!terminalEmitted) {
        terminalEmitted = true;
        this.events.append(runId, {
          type: "run.cancelled",
          payload: { status: "cancelled" },
        });
      }
      return { status: "cancelled" };
    };

    const finishFailed = (reason: string): RunOutcome => {
      if (!terminalEmitted) {
        terminalEmitted = true;
        this.events.append(runId, {
          type: "run.failed",
          payload: { status: "failed", reason },
        });
      }
      return { status: "failed", reason };
    };

    try {
      this.events.append(runId, {
        type: "run.started",
        payload: { task },
      });

      while (true) {
        if (signal.aborted) {
          return finishCancelled();
        }

        let rawResult: unknown;
        try {
          rawResult = await this.model.complete(transcript.slice(), signal);
        } catch (error) {
          if (signal.aborted || isAbortError(error)) {
            return finishCancelled();
          }

          const reason = safeErrorMessage(error);
          this.appendFatalError(runId, "MODEL_UNAVAILABLE", reason);
          return finishFailed(reason);
        }

        if (signal.aborted) {
          return finishCancelled();
        }

        let result: ModelResult;
        try {
          result = normalizeModelResult(rawResult);
        } catch (error) {
          this.appendRecoverableError(
            runId,
            transcript,
            "MODEL_RESPONSE_INVALID",
            `Model result could not be parsed: ${safeErrorMessage(error)}`,
            { expected: "ModelResult" },
          );
          continue;
        }
        if (result.kind === "invalid") {
          const details: JsonObject = {
            expected: "ModelResult",
          };
          if (result.excerpt !== undefined) {
            details.excerpt = result.excerpt;
          }
          this.appendRecoverableError(
            runId,
            transcript,
            "MODEL_RESPONSE_INVALID",
            result.reason,
            details,
          );
          continue;
        }

        if (result.kind === "unavailable") {
          const reason = limitText(result.reason, 512);
          this.appendFatalError(runId, "MODEL_UNAVAILABLE", reason);
          return finishFailed(reason);
        }

        const modelTurnPayload: JsonObject = { content: result.content };
        if (result.toolCall !== undefined) {
          modelTurnPayload.toolCall = toolCallToJson(result.toolCall);
        }
        this.events.append(runId, {
          type: "model.turn",
          payload: modelTurnPayload,
        });

        const assistantEntry = assistantTranscriptEntry(result.content, result.toolCall);
        transcript.push(assistantEntry);

        if (result.toolCall === undefined) {
          return finishCompleted();
        }

        const toolCall = result.toolCall;
        this.events.append(runId, {
          type: "tool.call",
          payload: toolCallToJson(toolCall),
        });

        const tool = this.tools.get(toolCall.name);
        if (tool === undefined) {
          const message = `Tool ${toolCall.name} is not registered.`;
          this.appendRecoverableError(
            runId,
            transcript,
            "TOOL_NOT_FOUND",
            message,
          );
          continue;
        }

        const validation = this.tools.validate(toolCall.name, toolCall.arguments);
        if (!validation.valid) {
          const message = `Arguments for tool ${tool.name} are invalid.`;
          this.appendRecoverableError(
            runId,
            transcript,
            "TOOL_ARGUMENTS_INVALID",
            message,
            { errors: validation.errors },
          );
          continue;
        }

        try {
          const value = await tool.execute(toolCall.arguments, {
            runId,
            signal,
          });

          if (signal.aborted) {
            return finishCancelled();
          }

          const resultValue = toJsonValue(value);
          if (resultValue === undefined) {
            const message = `Tool ${tool.name} returned a non-serializable result.`;
            this.appendToolFailure(
              runId,
              transcript,
              toolCall,
              "TOOL_RESULT_NOT_SERIALIZABLE",
              message,
            );
            continue;
          }

          this.events.append(runId, {
            type: "tool.result",
            payload: {
              toolCallId: toolCall.id,
              name: tool.name,
              ok: true,
              result: resultValue,
            },
          });
          transcript.push({
            role: "tool",
            toolCallId: toolCall.id,
            name: tool.name,
            ok: true,
            content: resultValue,
          });
        } catch (error) {
          if (signal.aborted || isAbortError(error)) {
            return finishCancelled();
          }

          this.appendToolFailure(
            runId,
            transcript,
            toolCall,
            "TOOL_EXECUTION_FAILED",
            safeErrorMessage(error),
          );
        }
      }
    } catch (error) {
      if (signal.aborted || isAbortError(error)) {
        return finishCancelled();
      }

      const reason = safeErrorMessage(error);
      this.appendFatalError(runId, "INTERNAL_ERROR", reason);
      return finishFailed(reason);
    }
  }

  private appendRecoverableError(
    runId: string,
    transcript: TranscriptEntry[],
    code: HarnessErrorCode,
    message: string,
    details?: JsonValue,
  ): void {
    const safeMessage = limitText(message, 512);
    const payload: JsonObject = {
      code,
      message: safeMessage,
      recoverable: true,
    };
    if (details !== undefined) {
      payload.details = details;
    }
    this.events.append(runId, { type: "harness.error", payload });

    const feedback: TranscriptEntry = {
      role: "harness_feedback",
      code,
      message: safeMessage,
    };
    if (details !== undefined) {
      feedback.details = details;
    }
    transcript.push(feedback);
  }

  private appendFatalError(
    runId: string,
    code: "MODEL_UNAVAILABLE" | "INTERNAL_ERROR",
    message: string,
  ): void {
    const safeMessage = limitText(message, 512);
    this.events.append(runId, {
      type: "harness.error",
      payload: {
        code,
        message: safeMessage,
        recoverable: false,
      },
    });
  }

  private appendToolFailure(
    runId: string,
    transcript: TranscriptEntry[],
    toolCall: ToolCall,
    code: "TOOL_EXECUTION_FAILED" | "TOOL_RESULT_NOT_SERIALIZABLE",
    message: string,
  ): void {
    const safeMessage = limitText(message, 512);
    this.events.append(runId, {
      type: "tool.result",
      payload: {
        toolCallId: toolCall.id,
        name: toolCall.name,
        ok: false,
        error: { code, message: safeMessage },
      },
    });

    const entry: TranscriptToolEntry = {
      role: "tool",
      toolCallId: toolCall.id,
      name: toolCall.name,
      ok: false,
      content: { error: safeMessage },
      error: { code, message: safeMessage },
    };
    transcript.push(entry);
  }
}

function normalizeModelResult(value: unknown): ModelResult {
  if (!isRecord(value) || typeof value.kind !== "string") {
    return invalidModelResult(value, "Model result is not an object with a kind.");
  }

  if (value.kind === "invalid") {
    if (typeof value.reason !== "string" || value.reason.trim().length === 0) {
      return invalidModelResult(value, "Invalid model result is missing its reason.");
    }
    const result: ModelResult = {
      kind: "invalid",
      code: "MODEL_RESPONSE_INVALID",
      reason: value.reason,
    };
    if (typeof value.excerpt === "string") {
      result.excerpt = limitText(value.excerpt, 256);
    }
    return result;
  }

  if (value.kind === "unavailable") {
    if (typeof value.reason !== "string" || value.reason.trim().length === 0) {
      return invalidModelResult(value, "Unavailable model result is missing its reason.");
    }
    return {
      kind: "unavailable",
      code: "MODEL_UNAVAILABLE",
      reason: value.reason,
    };
  }

  if (value.kind !== "turn" || typeof value.content !== "string") {
    return invalidModelResult(value, "Turn result must contain string content.");
  }

  if ("toolCalls" in value) {
    return invalidModelResult(value, "A model turn may contain at most one tool call.");
  }

  if (value.toolCall === undefined) {
    return { kind: "turn", content: value.content };
  }

  if (!isRecord(value.toolCall)) {
    return invalidModelResult(value, "Tool call must be an object.");
  }

  const { id, name, arguments: rawArguments } = value.toolCall;
  if (
    typeof id !== "string" ||
    id.trim().length === 0 ||
    typeof name !== "string" ||
    name.trim().length === 0
  ) {
    return invalidModelResult(value, "Tool call requires non-empty id and name.");
  }

  const args = toJsonValue(rawArguments);
  if (args === undefined) {
    return invalidModelResult(value, "Tool call arguments must be JSON-compatible.");
  }

  return {
    kind: "turn",
    content: value.content,
    toolCall: { id, name, arguments: args },
  };
}

function invalidModelResult(value: unknown, reason: string): ModelResult {
  const excerpt = safeExcerpt(value);
  const result: ModelResult = {
    kind: "invalid",
    code: "MODEL_RESPONSE_INVALID",
    reason,
  };
  if (excerpt !== undefined) {
    result.excerpt = excerpt;
  }
  return result;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toolCallToJson(toolCall: ToolCall): JsonObject {
  return {
    id: toolCall.id,
    name: toolCall.name,
    arguments: toJsonValue(toolCall.arguments) ?? null,
  };
}

function assistantTranscriptEntry(
  content: string,
  toolCall: ToolCall | undefined,
): TranscriptAssistantEntry {
  if (toolCall === undefined) {
    return { role: "assistant", content };
  }
  return { role: "assistant", content, toolCall };
}
