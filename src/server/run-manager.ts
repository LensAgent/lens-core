import { v7 as uuidv7 } from "uuid";
import type {
  CanonicalEvent,
  EventStore,
  ModelPort,
  RunController,
  RunSnapshot,
} from "../domain/types.js";
import { ActiveRunError, RunNotFoundError, RunTerminatedError, safeErrorMessage } from "../harness/errors.js";
import { Harness, type RunOutcome } from "../harness/harness.js";
import { ToolRegistry } from "../harness/tool-registry.js";

interface RunRecord extends RunSnapshot {
  controller: AbortController;
  promise: Promise<RunOutcome>;
}

export interface RunManagerDependencies {
  model: ModelPort;
  tools: ToolRegistry;
  events: EventStore;
  idFactory?: () => string;
}

export class RunManager {
  public readonly events: EventStore;

  private readonly harness: Harness;
  private readonly idFactory: () => string;
  private readonly records = new Map<string, RunRecord>();
  private activeRunId: string | undefined;

  public constructor(dependencies: RunManagerDependencies) {
    this.events = dependencies.events;
    this.harness = new Harness(dependencies.model, dependencies.tools, dependencies.events);
    this.idFactory = dependencies.idFactory ?? uuidv7;
  }

  public start(task: string): RunController {
    if (this.activeRunId !== undefined) {
      const active = this.records.get(this.activeRunId);
      if (active?.status === "running") {
        throw new ActiveRunError();
      }
      this.activeRunId = undefined;
    }

    const runId = this.idFactory();
    const controller = new AbortController();
    this.events.createRun(runId);

    const record: RunRecord = {
      runId,
      task,
      status: "running",
      controller,
      promise: Promise.resolve({ status: "failed", reason: "not started" } as RunOutcome),
    };
    this.records.set(runId, record);
    this.activeRunId = runId;

    record.promise = this.harness
      .execute(runId, task, controller.signal)
      .then((outcome) => {
        record.status = outcome.status;
        if (this.activeRunId === runId) {
          this.activeRunId = undefined;
        }
        return outcome;
      })
      .catch((error: unknown) => {
        const reason = safeErrorMessage(error);
        this.appendUnexpectedFailure(runId, reason);
        record.status = "failed";
        if (this.activeRunId === runId) {
          this.activeRunId = undefined;
        }
        return { status: "failed", reason };
      });

    return controllerOf(record, this.events);
  }

  public get(runId: string): RunSnapshot | undefined {
    const record = this.records.get(runId);
    return record === undefined ? undefined : snapshotOf(record);
  }

  public cancel(runId: string): void {
    const record = this.records.get(runId);
    if (record === undefined) {
      throw new RunNotFoundError(runId);
    }
    if (record.status !== "running") {
      throw new RunTerminatedError(runId);
    }
    record.controller.abort();
  }

  public async waitForTerminal(runId: string): Promise<RunOutcome> {
    const record = this.records.get(runId);
    if (record === undefined) {
      throw new RunNotFoundError(runId);
    }
    return record.promise;
  }

  private appendUnexpectedFailure(runId: string, reason: string): void {
    try {
      const history = this.events.history(runId);
      const last = history.at(-1);
      if (last?.type === "run.completed" || last?.type === "run.cancelled" || last?.type === "run.failed") {
        return;
      }
      this.events.append(runId, {
        type: "harness.error",
        payload: {
          code: "INTERNAL_ERROR",
          message: reason,
          recoverable: false,
        },
      });
      this.events.append(runId, {
        type: "run.failed",
        payload: { status: "failed", reason },
      });
    } catch {
      // There is no safe recovery if the event store itself has failed.
    }
  }
}

function snapshotOf(record: RunRecord): RunSnapshot {
  return {
    runId: record.runId,
    task: record.task,
    status: record.status,
  };
}

function controllerOf(record: RunRecord, events: EventStore): RunController {
  return {
    runId: record.runId,
    task: record.task,
    status: record.status,
    events: lazyEvents(record.runId, events),
    cancel: () => record.controller.abort(),
  };
}

function lazyEvents(runId: string, events: EventStore): AsyncIterable<CanonicalEvent> {
  return {
    [Symbol.asyncIterator](): AsyncIterator<CanonicalEvent> {
      return events.subscribe(runId)[Symbol.asyncIterator]();
    },
  };
}
