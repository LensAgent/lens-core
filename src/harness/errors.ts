import type { JsonValue } from "../domain/types.js";

export type HarnessErrorCode =
  | "TOOL_NOT_FOUND"
  | "TOOL_ARGUMENTS_INVALID"
  | "MODEL_RESPONSE_INVALID"
  | "MODEL_UNAVAILABLE"
  | "TOOL_EXECUTION_FAILED"
  | "TOOL_RESULT_NOT_SERIALIZABLE"
  | "INTERNAL_ERROR";

export class RunNotFoundError extends Error {
  public constructor(runId: string) {
    super(`Run ${runId} was not found.`);
    this.name = "RunNotFoundError";
  }
}

export class ActiveRunError extends Error {
  public constructor() {
    super("Another Run is already active.");
    this.name = "ActiveRunError";
  }
}

export class RunTerminatedError extends Error {
  public constructor(runId: string) {
    super(`Run ${runId} is already terminated.`);
    this.name = "RunTerminatedError";
  }
}

export class InvalidCursorError extends Error {
  public constructor() {
    super("Last-Event-ID must be a non-negative integer.");
    this.name = "InvalidCursorError";
  }
}

export class InvalidRequestError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "InvalidRequestError";
  }
}

export function safeErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return limitText(error.message, 512);
  }

  return "The operation failed.";
}

export function limitText(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : `${value.slice(0, maxLength - 1)}…`;
}

export function toJsonValue(value: unknown): JsonValue | undefined {
  const seen = new WeakSet<object>();

  const visit = (candidate: unknown): JsonValue | undefined => {
    if (candidate === null) {
      return null;
    }

    switch (typeof candidate) {
      case "string":
      case "boolean":
        return candidate;
      case "number":
        return Number.isFinite(candidate) ? candidate : undefined;
      case "undefined":
      case "bigint":
      case "function":
      case "symbol":
        return undefined;
      default:
        break;
    }

    if (typeof candidate !== "object" || seen.has(candidate)) {
      return undefined;
    }
    seen.add(candidate);

    if (Array.isArray(candidate)) {
      const values: JsonValue[] = [];
      for (const item of candidate) {
        const value = visit(item);
        if (value === undefined) {
          return undefined;
        }
        values.push(value);
      }
      seen.delete(candidate);
      return values;
    }

    const prototype = Object.getPrototypeOf(candidate);
    if (prototype !== Object.prototype && prototype !== null) {
      return undefined;
    }

    const object: { [key: string]: JsonValue } = {};
    for (const key of Object.keys(candidate)) {
      let propertyValue: unknown;
      try {
        propertyValue = (candidate as Record<string, unknown>)[key];
      } catch {
        return undefined;
      }

      const value = visit(propertyValue);
      if (value === undefined) {
        return undefined;
      }
      object[key] = value;
    }
    seen.delete(candidate);
    return object;
  };

  return visit(value);
}

export function safeExcerpt(value: unknown): string | undefined {
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) {
      return undefined;
    }
    return limitText(serialized, 256);
  } catch {
    return "<unserializable>";
  }
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}
