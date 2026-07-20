import type { Application } from "express";
import type { ModelPort, ToolDefinition } from "../domain/types.js";
import { InMemoryEventStore } from "../harness/event-store.js";
import { ToolRegistry } from "../harness/tool-registry.js";
import { ScriptedFakeModel } from "../testing/fake-model.js";
import { echoTool } from "../tools/echo.js";
import { createApp } from "../transport/http/app.js";
import { RunManager } from "./run-manager.js";

export interface Phase0Server {
  app: Application;
  events: InMemoryEventStore;
  runs: RunManager;
}

export function createPhase0Server(
  model: ModelPort = new ScriptedFakeModel(),
  tools: readonly ToolDefinition[] = [echoTool],
): Phase0Server {
  const events = new InMemoryEventStore();
  const runs = new RunManager({
    model,
    tools: new ToolRegistry(tools),
    events,
  });

  return {
    app: createApp({ runs }),
    events,
    runs,
  };
}
