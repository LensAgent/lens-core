import type { ModelPort, ModelResult, TranscriptEntry } from "../domain/types.js";

export type FakeModelResolver = (
  transcript: readonly TranscriptEntry[],
  signal: AbortSignal,
) => unknown | Promise<unknown>;

export type FakeModelStep = ModelResult | FakeModelResolver;

export class ScriptedFakeModel implements ModelPort {
  public readonly calls: TranscriptEntry[][] = [];

  private readonly steps: FakeModelStep[];

  public constructor(steps: readonly FakeModelStep[] = []) {
    this.steps = [...steps];
  }

  public async complete(
    transcript: readonly TranscriptEntry[],
    signal: AbortSignal,
  ): Promise<ModelResult> {
    if (signal.aborted) {
      throw abortError();
    }

    this.calls.push([...transcript]);
    const step = this.steps.shift();
    const result =
      step === undefined
        ? { kind: "turn", content: "done" }
        : typeof step === "function"
          ? await step(transcript, signal)
          : step;

    if (signal.aborted) {
      throw abortError();
    }

    return result as ModelResult;
  }
}

export function abortError(): Error {
  const error = new Error("The operation was aborted.");
  error.name = "AbortError";
  return error;
}
