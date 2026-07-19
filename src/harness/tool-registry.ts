import { Ajv, type ErrorObject, type ValidateFunction } from "ajv";
import type { ToolDefinition } from "../domain/types.js";

interface RegisteredTool {
  definition: ToolDefinition;
  validate: ValidateFunction;
}

export interface ArgumentValidation {
  valid: boolean;
  errors: string[];
}

export class ToolRegistry {
  private readonly tools = new Map<string, RegisteredTool>();

  public constructor(definitions: readonly ToolDefinition[]) {
    const ajv = new Ajv({ strict: true });

    for (const definition of definitions) {
      if (this.tools.has(definition.name)) {
        throw new Error(`Duplicate tool name: ${definition.name}`);
      }

      this.tools.set(definition.name, {
        definition,
        validate: ajv.compile(definition.inputSchema),
      });
    }
  }

  public get(name: string): ToolDefinition | undefined {
    return this.tools.get(name)?.definition;
  }

  public validate(name: string, args: unknown): ArgumentValidation {
    const tool = this.tools.get(name);
    if (tool === undefined) {
      return { valid: false, errors: ["tool is not registered"] };
    }

    const valid = tool.validate(args);
    return {
      valid,
      errors: valid ? [] : formatAjvErrors(tool.validate.errors),
    };
  }
}

function formatAjvErrors(errors: ErrorObject[] | null | undefined): string[] {
  if (errors === null || errors === undefined || errors.length === 0) {
    return ["arguments do not match the tool schema"];
  }

  return errors.slice(0, 8).map((error) => {
    const location = error.instancePath.length > 0 ? error.instancePath : "/";
    return `${location} ${error.message ?? "is invalid"}`;
  });
}
