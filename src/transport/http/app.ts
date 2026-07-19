import express, {
  type Application,
  type NextFunction,
  type Request,
  type Response,
} from "express";
import type { CanonicalEvent } from "../../domain/types.js";
import { InvalidCursorError, InvalidRequestError } from "../../harness/errors.js";
import { RunManager } from "../../server/run-manager.js";
import { HttpError, mapHttpError } from "./errors.js";

export interface HttpAppDependencies {
  runs: RunManager;
}

export function createApp(dependencies: HttpAppDependencies): Application {
  const app = express();

  app.disable("x-powered-by");
  app.use(express.json({ limit: "64kb" }));

  app.post("/runs", (request, response) => {
    const body = request.body as unknown;
    const task = parseTask(body);
    const run = dependencies.runs.start(task);

    response.status(202).json({
      runId: run.runId,
      status: run.status,
      urls: {
        status: `/runs/${encodeURIComponent(run.runId)}`,
        events: `/runs/${encodeURIComponent(run.runId)}/events`,
        history: `/runs/${encodeURIComponent(run.runId)}/history`,
        cancel: `/runs/${encodeURIComponent(run.runId)}/cancel`,
      },
    });
  });

  app.get("/runs/:runId", (request, response) => {
    const run = dependencies.runs.get(request.params.runId);
    if (run === undefined) {
      throw new HttpError(404, "RUN_NOT_FOUND", "Run was not found.");
    }
    response.json(run);
  });

  app.get("/runs/:runId/history", (request, response) => {
    const run = dependencies.runs.get(request.params.runId);
    if (run === undefined) {
      throw new HttpError(404, "RUN_NOT_FOUND", "Run was not found.");
    }
    response.json({
      runId: run.runId,
      events: dependencies.runs.events.history(run.runId),
    });
  });

  app.post("/runs/:runId/cancel", (request, response) => {
    dependencies.runs.cancel(request.params.runId);
    response.status(202).json({
      runId: request.params.runId,
      status: "cancel_requested",
    });
  });

  app.get("/runs/:runId/events", async (request, response, next) => {
    try {
      const run = dependencies.runs.get(request.params.runId);
      if (run === undefined) {
        throw new HttpError(404, "RUN_NOT_FOUND", "Run was not found.");
      }

      const afterSeq = parseLastEventId(request.get("Last-Event-ID"));
      const iterable = dependencies.runs.events.subscribe(run.runId, afterSeq);
      const iterator = iterable[Symbol.asyncIterator]();
      let closed = false;

      const close = (): void => {
        if (closed) {
          return;
        }
        closed = true;
        void iterator.return?.();
      };

      request.once("close", close);
      response.once("close", close);
      response.status(200);
      response.setHeader("Content-Type", "text/event-stream");
      response.setHeader("Cache-Control", "no-cache");
      response.setHeader("Connection", "keep-alive");
      response.flushHeaders();

      try {
        while (!closed) {
          const result = await iterator.next();
          if (result.done || result.value === undefined) {
            break;
          }

          writeSseEvent(response, result.value);
          if (isTerminalEvent(result.value)) {
            break;
          }
        }
      } finally {
        request.off("close", close);
        response.off("close", close);
        await iterator.return?.();
        if (!response.writableEnded) {
          response.end();
        }
      }
    } catch (error) {
      next(error);
    }
  });

  app.use((_request, _response, next) => {
    next(new HttpError(404, "NOT_FOUND", "Route was not found."));
  });

  app.use(
    (
      error: unknown,
      _request: Request,
      response: Response,
      next: NextFunction,
    ) => {
      if (response.headersSent) {
        next(error);
        return;
      }

      const mapped = mapHttpError(error);
      response.status(mapped.status).type("application/json").json({
        error: {
          code: mapped.code,
          message: mapped.message,
        },
      });
    },
  );

  return app;
}

function parseTask(body: unknown): string {
  if (
    typeof body !== "object" ||
    body === null ||
    Array.isArray(body) ||
    !Object.prototype.hasOwnProperty.call(body, "task")
  ) {
    throw new InvalidRequestError("Request body must contain a non-empty task string.");
  }

  const record = body as Record<string, unknown>;
  if (
    Object.keys(record).some((key) => key !== "task") ||
    typeof record.task !== "string" ||
    record.task.trim().length === 0
  ) {
    throw new InvalidRequestError("Request body must contain a non-empty task string.");
  }

  return record.task;
}

function parseLastEventId(value: string | undefined): number {
  if (value === undefined) {
    return 0;
  }
  if (!/^\d+$/.test(value)) {
    throw new InvalidCursorError();
  }

  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new InvalidCursorError();
  }
  return parsed;
}

function writeSseEvent(response: Response, event: CanonicalEvent): void {
  response.write(`id: ${event.seq}\n`);
  response.write(`event: ${event.type}\n`);
  response.write(`data: ${JSON.stringify(event)}\n\n`);
}

function isTerminalEvent(event: CanonicalEvent): boolean {
  return (
    event.type === "run.completed" ||
    event.type === "run.cancelled" ||
    event.type === "run.failed"
  );
}
