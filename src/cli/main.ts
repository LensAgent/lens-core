import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { resolve } from "node:path";
import type { Server } from "node:http";
import type { Application } from "express";
import { createDemoModel } from "./demo-model.js";
import {
  cancelRun,
  createRun,
  streamRunEvents,
  CliHttpError,
} from "./http-client.js";
import { HELP_TEXT, renderEvent, terminalExitCode } from "./render.js";
import { createPhase0Server } from "../server/phase0.js";

export interface SignalSource {
  on(event: "SIGINT", listener: () => void): unknown;
  off(event: "SIGINT", listener: () => void): unknown;
}

export interface CliIo {
  stdin: NodeJS.ReadableStream;
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  signals: SignalSource;
  exit?: (code: number) => never;
}

interface CliOptions {
  json: boolean;
  verbose: boolean;
  help: boolean;
  task?: string;
}

export class CliUsageError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "CliUsageError";
  }
}

export async function runCli(
  argv: readonly string[],
  io: CliIo = defaultCliIo,
): Promise<number> {
  let options: CliOptions;
  try {
    options = parseCliOptions(argv);
  } catch (error) {
    writeLine(io.stderr, errorMessage(error));
    writeLine(io.stderr, "Use --help for usage.");
    return 1;
  }

  if (options.help) {
    writeLine(io.stdout, HELP_TEXT.trimEnd());
    return 0;
  }

  let task: string;
  try {
    task = await resolveTask(options.task, io);
  } catch (error) {
    writeLine(io.stderr, errorMessage(error));
    return 1;
  }

  let server: Server | undefined;
  let runId: string | undefined;
  let baseUrl: string | undefined;
  let cancelRequested = false;
  let forceExit = false;
  let cancellationPromise: Promise<void> | undefined;

  const requestCancellation = (): void => {
    cancelRequested = true;
    if (runId === undefined || baseUrl === undefined || cancellationPromise !== undefined) {
      return;
    }

    cancellationPromise = cancelRun(baseUrl, runCancelUrl).catch((error: unknown) => {
      writeLine(io.stderr, `Cancel request failed: ${errorMessage(error)}`);
    });
  };
  let runCancelUrl = "";
  const onSigint = (): void => {
    if (cancelRequested) {
      forceExit = true;
      writeLine(io.stderr, "Second Ctrl-C received; exiting.");
      io.exit?.(130);
      return;
    }
    requestCancellation();
  };

  try {
    const phase0 = createPhase0Server(createDemoModel());
    const listening = await listen(phase0.app);
    server = listening.server;
    baseUrl = listening.baseUrl;
    if (options.verbose) {
      writeLine(io.stderr, `Demo server listening at ${baseUrl}`);
    }

    io.signals.on("SIGINT", onSigint);
    const created = await createRun(baseUrl, task);
    runId = created.runId;
    runCancelUrl = created.urls.cancel;
    if (cancelRequested) {
      requestCancellation();
    }

    let exitCode: number | undefined;
    for await (const event of streamRunEvents(baseUrl, created.urls.events, created.runId)) {
      writeLine(io.stdout, renderEvent(event, options.json ? "json" : "human"));
      const eventExitCode = terminalExitCode(event);
      if (eventExitCode !== undefined) {
        exitCode = eventExitCode;
        break;
      }
    }

    if (exitCode === undefined) {
      throw new CliHttpError("SSE stream ended before a terminal event.");
    }
    return forceExit ? 130 : exitCode;
  } catch (error) {
    writeLine(io.stderr, errorMessage(error));
    return forceExit ? 130 : 1;
  } finally {
    io.signals.off("SIGINT", onSigint);
    if (server !== undefined) {
      await closeServer(server);
      if (options.verbose) {
        writeLine(io.stderr, "Demo server closed.");
      }
    }
  }
}

export function parseCliOptions(argv: readonly string[]): CliOptions {
  const args = argv[0] === "--" ? argv.slice(1) : [...argv];
  const parsed = parseArgs({
    args,
    options: {
      json: { type: "boolean" },
      verbose: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
    allowPositionals: true,
    strict: true,
  });

  if (parsed.positionals.length > 1) {
    throw new CliUsageError("Only one task positional argument is allowed.");
  }

  const options: CliOptions = {
    json: parsed.values.json === true,
    verbose: parsed.values.verbose === true,
    help: parsed.values.help === true,
  };
  const task = parsed.positionals[0];
  if (task !== undefined) {
    options.task = task;
  }
  return options;
}

async function resolveTask(task: string | undefined, io: CliIo): Promise<string> {
  if (task !== undefined) {
    return validateTask(task);
  }

  if (isTerminalInput(io.stdin)) {
    write(io.stderr, "Task: ");
  }
  const reader = createInterface({ input: io.stdin, terminal: false });
  try {
    for await (const line of reader) {
      return validateTask(line);
    }
  } finally {
    reader.close();
  }
  throw new CliUsageError("A task is required.");
}

function validateTask(task: string): string {
  if (task.trim().length === 0) {
    throw new CliUsageError("Task must not be empty.");
  }
  return task;
}

function listen(app: Application): Promise<{ server: Server; baseUrl: string }> {
  const server = app.listen(0, "127.0.0.1");
  return new Promise((resolvePromise, reject) => {
    const onError = (error: Error): void => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off("error", onError);
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("Demo server did not expose a TCP address."));
        return;
      }
      resolvePromise({
        server,
        baseUrl: `http://127.0.0.1:${address.port}`,
      });
    };
    server.once("error", onError);
    server.once("listening", onListening);
  });
}

async function closeServer(server: Server): Promise<void> {
  if (!server.listening) {
    return;
  }
  await new Promise<void>((resolvePromise) => {
    server.close(() => resolvePromise());
  });
}

function isTerminalInput(stream: NodeJS.ReadableStream): boolean {
  return "isTTY" in stream && stream.isTTY === true;
}

function writeLine(stream: NodeJS.WritableStream, value: string): void {
  stream.write(`${value}\n`);
}

function write(stream: NodeJS.WritableStream, value: string): void {
  stream.write(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "CLI failed.";
}

const defaultCliIo: CliIo = {
  stdin: process.stdin,
  stdout: process.stdout,
  stderr: process.stderr,
  signals: process,
  exit: process.exit.bind(process),
};

const currentModule = fileURLToPath(import.meta.url);
const invokedModule = process.argv[1] === undefined ? undefined : resolve(process.argv[1]);
if (invokedModule === currentModule) {
  runCli(process.argv.slice(2)).then((exitCode) => {
    process.exitCode = exitCode;
  });
}
