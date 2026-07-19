import type { CanonicalEvent } from "../domain/types.js";

const MAX_HUMAN_PAYLOAD_LENGTH = 4096;

export type CliOutputMode = "human" | "json";

export function renderEvent(event: CanonicalEvent, mode: CliOutputMode): string {
  if (mode === "json") {
    return JSON.stringify(event);
  }

  const payload = shorten(JSON.stringify(event.payload), MAX_HUMAN_PAYLOAD_LENGTH);
  return `[${event.seq}] ${event.type} ${payload}`;
}

export function terminalExitCode(event: CanonicalEvent): number | undefined {
  switch (event.type) {
    case "run.completed":
      return 0;
    case "run.cancelled":
      return 130;
    case "run.failed":
      return 1;
    default:
      return undefined;
  }
}

export const HELP_TEXT = `Usage:
  pnpm demo -- [options] [task]

Options:
  --json       output one Canonical Event per line as NDJSON
  --verbose    write server lifecycle diagnostics to stderr
  --help       show this help

If task is omitted, one line is read from stdin. The demo creates one Run and exits at terminal.
`;

function shorten(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : `${value.slice(0, maxLength - 1)}…`;
}
