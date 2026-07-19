import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import { PassThrough, Readable } from "node:stream";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { runCli, type CliIo, type SignalSource } from "../src/cli/main.js";

interface ChildResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

describe("Phase 0 Demo CLI", () => {
  it("runs one happy-path Run and renders the complete timeline", async () => {
    const result = await runCliProcess(["show the loop"]);

    expect(result.code).toBe(0);
    expect(result.signal).toBeNull();
    expect(result.stderr).toBe("");
    expect(eventTypesFromHumanOutput(result.stdout)).toEqual([
      "run.started",
      "model.turn",
      "tool.call",
      "tool.result",
      "model.turn",
      "run.completed",
    ]);
    expect(result.stdout).toContain('"value":"show the loop"');
  });

  it("writes one Canonical Event per line in JSON mode", async () => {
    const result = await runCliProcess(["--json", "json task"]);

    expect(result.code).toBe(0);
    const events = result.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { type: string; seq: number });
    expect(events.map((event) => event.type)).toEqual([
      "run.started",
      "model.turn",
      "tool.call",
      "tool.result",
      "model.turn",
      "run.completed",
    ]);
    expect(events.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("keeps verbose server diagnostics on stderr", async () => {
    const result = await runCliProcess(["--json", "--verbose", "verbose task"]);

    expect(result.code).toBe(0);
    expect(result.stderr).toContain("Demo server listening at http://127.0.0.1:");
    expect(result.stderr).toContain("Demo server closed.");
    expect(result.stdout.trim().split("\n")).toHaveLength(6);
    for (const line of result.stdout.trim().split("\n")) {
      expect(() => JSON.parse(line)).not.toThrow();
    }
  });

  it("reads one task from stdin when no positional task is supplied", async () => {
    const result = await runCliProcess([], "stdin task\n");

    expect(result.code).toBe(0);
    expect(result.stdout).toContain('"task":"stdin task"');
  });

  it("prints help without starting the Server", async () => {
    const result = await runCliProcess(["--help"]);

    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("pnpm demo -- [options] [task]");
  });

  it("rejects unknown options and multiple tasks", async () => {
    const unknown = await runCliProcess(["--unknown"]);
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain("Unknown option");

    const multiple = await runCliProcess(["first", "second"]);
    expect(multiple.code).toBe(1);
    expect(multiple.stderr).toContain("Only one task positional argument is allowed.");
  });

  it("sends HTTP cancel on the first SIGINT and exits with 130", async () => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let stdoutText = "";
    let stderrText = "";
    stdout.on("data", (chunk: Buffer | string) => {
      stdoutText += chunk.toString();
    });
    stderr.on("data", (chunk: Buffer | string) => {
      stderrText += chunk.toString();
    });

    const signalEmitter = new EventEmitter();
    const signalSource = signalEmitter as unknown as SignalSource;
    const io: CliIo = {
      stdin: Readable.from([]),
      stdout,
      stderr,
      signals: signalSource,
    };
    const cliPromise = runCli(["cancel me"], io);
    const timer = setTimeout(() => signalEmitter.emit("SIGINT"), 40);

    const code = await cliPromise;
    clearTimeout(timer);

    expect(code).toBe(130);
    expect(stdoutText).toContain("run.cancelled");
    expect(stderrText).toBe("");
  });
});

async function runCliProcess(args: readonly string[], stdin = ""): Promise<ChildResult> {
  const tsxEntrypoint = resolve(process.cwd(), "node_modules/tsx/dist/cli.mjs");
  const child = spawn(
    process.execPath,
    [tsxEntrypoint, "src/cli/main.ts", ...args],
    {
      cwd: process.cwd(),
      env: { ...process.env, FORCE_COLOR: "0" },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );

  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  child.stdin.end(stdin);

  const [code, signal] = await new Promise<[number | null, NodeJS.Signals | null]>(
    (resolvePromise, reject) => {
      child.once("error", reject);
      child.once("close", (exitCode, exitSignal) => {
        resolvePromise([exitCode, exitSignal]);
      });
    },
  );

  return { code, signal, stdout, stderr };
}

function eventTypesFromHumanOutput(output: string): string[] {
  return output
    .trim()
    .split("\n")
    .map((line) => line.replace(/^\[\d+\] ([^ ]+).*$/, "$1"));
}
