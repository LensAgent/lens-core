import type { JsonValue, ToolDefinition } from "../domain/types.js";
import { toJsonValue } from "../harness/errors.js";

export const echoTool: ToolDefinition = {
  name: "echo",
  description: "Returns the supplied JSON value unchanged.",
  inputSchema: {
    type: "object",
    properties: {
      value: {},
    },
    required: ["value"],
    additionalProperties: false,
  },
  async execute(args): Promise<JsonValue> {
    if (typeof args !== "object" || args === null || Array.isArray(args)) {
      throw new Error("echo arguments must be an object.");
    }

    const value = toJsonValue((args as Record<string, unknown>).value);
    if (value === undefined) {
      throw new Error("echo requires a JSON-compatible value.");
    }

    return { value };
  },
};
