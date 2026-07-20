import type { ModelPort, TranscriptEntry } from "../domain/types.js";
import { abortError, ScriptedFakeModel } from "../testing/fake-model.js";

const DEFAULT_STEP_DELAY_MS = 150;

export function createDemoModel(
  stepDelayMs = DEFAULT_STEP_DELAY_MS,
): ModelPort {
  return new ScriptedFakeModel([
    async (transcript, signal) => {
      await wait(stepDelayMs, signal);
      const task = userTask(transcript);
      return {
        kind: "turn",
        content: "Demo model requests the echo tool.",
        toolCall: {
          id: "demo-echo-1",
          name: "echo",
          arguments: { value: task },
        },
      };
    },
    async (_transcript, signal) => {
      await wait(stepDelayMs, signal);
      return {
        kind: "turn",
        content: "Demo completed after receiving the echo result.",
      };
    },
  ]);
}

function userTask(transcript: readonly TranscriptEntry[]): string {
  const userEntry = transcript.find((entry) => entry.role === "user");
  return userEntry?.content ?? "demo task";
}

function wait(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(abortError());
  }

  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, milliseconds);
    const onAbort = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      reject(abortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
