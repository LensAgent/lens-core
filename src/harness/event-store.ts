import { RunNotFoundError } from "./errors.js";
import type {
  CanonicalEvent,
  EventStore,
  UnsequencedEvent,
} from "../domain/types.js";

interface StoredRun {
  events: CanonicalEvent[];
  terminal: boolean;
  subscribers: Set<EventSubscription>;
}

interface PendingNext {
  resolve: (result: IteratorResult<CanonicalEvent>) => void;
}

class EventSubscription implements AsyncIterable<CanonicalEvent>, AsyncIterator<CanonicalEvent> {
  private readonly queue: CanonicalEvent[];
  private readonly pending: PendingNext[] = [];
  private closed = false;

  public constructor(initialEvents: readonly CanonicalEvent[]) {
    this.queue = [...initialEvents];
  }

  public [Symbol.asyncIterator](): AsyncIterator<CanonicalEvent> {
    return this;
  }

  public next(): Promise<IteratorResult<CanonicalEvent>> {
    const event = this.queue.shift();
    if (event !== undefined) {
      return Promise.resolve({ value: event, done: false });
    }

    if (this.closed) {
      return Promise.resolve({ value: undefined, done: true });
    }

    return new Promise<IteratorResult<CanonicalEvent>>((resolve) => {
      this.pending.push({ resolve });
    });
  }

  public return(): Promise<IteratorResult<CanonicalEvent>> {
    this.close();
    return Promise.resolve({ value: undefined, done: true });
  }

  public push(event: CanonicalEvent): void {
    if (this.closed) {
      return;
    }

    const waiter = this.pending.shift();
    if (waiter !== undefined) {
      waiter.resolve({ value: event, done: false });
      return;
    }

    this.queue.push(event);
  }

  public close(): void {
    if (this.closed) {
      return;
    }

    this.closed = true;
    while (this.pending.length > 0) {
      this.pending.shift()?.resolve({ value: undefined, done: true });
    }
  }
}

export class InMemoryEventStore implements EventStore {
  private readonly runs = new Map<string, StoredRun>();

  public createRun(runId: string): void {
    if (this.runs.has(runId)) {
      throw new Error(`Run ${runId} already exists.`);
    }

    this.runs.set(runId, {
      events: [],
      terminal: false,
      subscribers: new Set(),
    });
  }

  public hasRun(runId: string): boolean {
    return this.runs.has(runId);
  }

  public append(runId: string, event: UnsequencedEvent): CanonicalEvent {
    const run = this.runs.get(runId);
    if (run === undefined) {
      throw new RunNotFoundError(runId);
    }

    const canonicalEvent: CanonicalEvent = {
      protocolVersion: "0.1",
      runId,
      seq: run.events.length + 1,
      type: event.type,
      payload: event.payload,
    };
    run.events.push(canonicalEvent);

    for (const subscriber of run.subscribers) {
      subscriber.push(canonicalEvent);
    }

    if (isTerminalEvent(event.type)) {
      run.terminal = true;
      for (const subscriber of run.subscribers) {
        subscriber.close();
      }
    }

    return canonicalEvent;
  }

  public history(runId: string): readonly CanonicalEvent[] {
    const run = this.runs.get(runId);
    if (run === undefined) {
      throw new RunNotFoundError(runId);
    }

    return run.events.slice();
  }

  public subscribe(runId: string, afterSeq = 0): AsyncIterable<CanonicalEvent> {
    const run = this.runs.get(runId);
    if (run === undefined) {
      throw new RunNotFoundError(runId);
    }

    const subscription = new EventSubscription(
      run.events.filter((event) => event.seq > afterSeq),
    );
    run.subscribers.add(subscription);

    if (run.terminal) {
      subscription.close();
    }

    return {
      [Symbol.asyncIterator](): AsyncIterator<CanonicalEvent> {
        return {
          next: () => subscription.next(),
          return: () => {
            run.subscribers.delete(subscription);
            return subscription.return();
          },
        };
      },
    };
  }
}

function isTerminalEvent(type: UnsequencedEvent["type"]): boolean {
  return (
    type === "run.completed" ||
    type === "run.cancelled" ||
    type === "run.failed"
  );
}
