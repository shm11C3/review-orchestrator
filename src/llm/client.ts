import { toJsonSchema } from "@valibot/to-json-schema";
import type * as v from "valibot";
import type { LlmConfig } from "../policy/schema.js";

export interface JsonRequest<T> {
  system: string;
  user: string;
  schema: v.GenericSchema<unknown, T>;
  /** Hint used by providers that need a name for the schema. */
  schemaName: string;
  maxTokens?: number;
}

/** Minimal provider-neutral interface: one call that returns schema-validated JSON. */
export interface LlmClient {
  readonly id: string;
  readonly model: string;
  generateJson<T>(req: JsonRequest<T>): Promise<T>;
}

export class LlmError extends Error {
  constructor(
    message: string,
    readonly kind: "unavailable" | "invalid_output" | "refused" | "config",
  ) {
    super(message);
    this.name = "LlmError";
  }
}

export type LlmFactory = (config: LlmConfig, env: Record<string, string | undefined>) => LlmClient;

/** Strip ``` fences and surrounding prose that some models add around JSON. */
export function extractJson(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  const candidate = (fenced?.[1] ?? text).trim();
  const start = candidate.search(/[[{]/);
  if (start < 0) throw new LlmError("model output contains no JSON", "invalid_output");
  try {
    return JSON.parse(candidate.slice(start));
  } catch {
    const end = Math.max(candidate.lastIndexOf("}"), candidate.lastIndexOf("]"));
    try {
      return JSON.parse(candidate.slice(start, end + 1));
    } catch (e) {
      throw new LlmError(
        `model output is not valid JSON: ${(e as Error).message}`,
        "invalid_output",
      );
    }
  }
}

/** JSON Schema for a request's output schema, without the `$schema` marker. */
export function outputJsonSchema(schema: v.GenericSchema): Record<string, unknown> {
  const { $schema: _ignored, ...rest } = toJsonSchema(schema) as Record<string, unknown>;
  return rest;
}
