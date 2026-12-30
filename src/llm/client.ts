import { toJsonSchema } from "@valibot/to-json-schema";
import type * as v from "valibot";
import type { TokenUsage } from "../core/types.js";
import type { WorkRef } from "./own-work.js";
import type { LlmConfig } from "../policy/schema.js";

export interface JsonRequest<T> {
  system: string;
  user: string;
  schema: v.GenericSchema<unknown, T>;
  /** Hint used by providers that need a name for the schema. */
  schemaName: string;
  maxTokens?: number;
  /**
   * Called once per API call (per turn of a tool loop) with that call's usage, including a
   * call that then fails (for example cut off at max_tokens). Not called when the provider
   * returns no usage.
   */
  onUsage?: (usage: TokenUsage) => void;
}

/** A read-only tool the model may call while it works toward its JSON answer. */
export interface LlmTool {
  name: string;
  description: string;
  /** JSON Schema of the tool's input (an object schema). */
  inputSchema: Record<string, unknown>;
}

/** What a tool hands back to the model. An error is text too, so the model can adapt. */
export interface ToolResult {
  text: string;
  isError?: boolean;
}

/** Tool implementations by tool name. They own their budgets and never throw for bad input. */
export type ToolHandlers = Record<string, (input: unknown) => Promise<ToolResult>>;

/**
 * Hard stop for the loop itself, whatever the handlers do: the number of model turns after
 * which a client gives up instead of calling the model again.
 */
export interface ToolLoopBudget {
  maxTurns: number;
  /**
   * Called when the model ends its turn with an answer. A returned text is sent back to it
   * instead of accepting the answer, and the loop goes on; undefined accepts the answer.
   * Not called on the last turn.
   */
  onAnswer?: () => string | undefined;
}

/** Minimal provider-neutral interface: one call that returns schema-validated JSON. */
export interface LlmClient {
  readonly id: string;
  readonly model: string;
  /**
   * Throws when this client must not work on that pull request. Called before anything of the
   * pull request is sent; a client without it may work on any.
   */
  assertMayWorkOn?(work: WorkRef): void;
  generateJson<T>(req: JsonRequest<T>): Promise<T>;
  /**
   * Like generateJson, but the model may call `tools` first (a tool loop). Optional: a
   * client without it (openai-compatible) is used without tools.
   */
  generateJsonWithTools?<T>(
    req: JsonRequest<T>,
    tools: readonly LlmTool[],
    handlers: ToolHandlers,
    budget: ToolLoopBudget,
  ): Promise<T>;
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
