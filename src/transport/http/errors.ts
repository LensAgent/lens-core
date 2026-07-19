import {
  ActiveRunError,
  InvalidCursorError,
  InvalidRequestError,
  RunNotFoundError,
  RunTerminatedError,
} from "../../harness/errors.js";

export class HttpError extends Error {
  public readonly status: number;
  public readonly code: string;

  public constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
  }
}

export interface MappedHttpError {
  status: number;
  code: string;
  message: string;
}

export function mapHttpError(error: unknown): MappedHttpError {
  if (error instanceof HttpError) {
    return error;
  }
  if (error instanceof InvalidRequestError) {
    return { status: 400, code: "INVALID_REQUEST", message: error.message };
  }
  if (error instanceof InvalidCursorError) {
    return { status: 400, code: "INVALID_CURSOR", message: error.message };
  }
  if (error instanceof RunNotFoundError) {
    return { status: 404, code: "RUN_NOT_FOUND", message: "Run was not found." };
  }
  if (error instanceof ActiveRunError) {
    return { status: 409, code: "ACTIVE_RUN_EXISTS", message: error.message };
  }
  if (error instanceof RunTerminatedError) {
    return { status: 409, code: "RUN_TERMINATED", message: error.message };
  }

  if (isBodyParserError(error)) {
    if (error.type === "entity.too.large" || error.status === 413) {
      return {
        status: 413,
        code: "REQUEST_BODY_TOO_LARGE",
        message: "Request JSON body must not exceed 64 KiB.",
      };
    }
    return { status: 400, code: "INVALID_JSON", message: "Request body must be valid JSON." };
  }

  return {
    status: 500,
    code: "INTERNAL_ERROR",
    message: "Internal server error.",
  };
}

interface BodyParserError extends Error {
  type?: string;
  status?: number;
  statusCode?: number;
}

function isBodyParserError(error: unknown): error is BodyParserError {
  if (!(error instanceof Error)) {
    return false;
  }

  const candidate = error as BodyParserError;
  return (
    candidate.type === "entity.parse.failed" ||
    candidate.type === "entity.too.large" ||
    candidate.status === 413 ||
    candidate.statusCode === 413
  );
}
