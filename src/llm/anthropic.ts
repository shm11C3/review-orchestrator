import Anthropic, {
  APIError,
  AuthenticationError,
  BadRequestError,
  PermissionDeniedError,
} from "@anthropic-ai/sdk";
import { jsonSchemaOutputFormat } from "@anthropic-ai/sdk/helpers/json-schema";
import * as v from "valibot";
import type { LlmConfig } from "../policy/schema.js";
import { type JsonRequest, type LlmClient, LlmError, outputJsonSchema } from "./client.js";

type AnthropicConfig = Extract<LlmConfig, { adapter: "anthropic" }>;

type Effort = AnthropicConfig["effort"];

/**
 * One structured-output call on an Anthropic Messages client. Shared by the Claude API
 * client and the Amazon Bedrock client, which expose the same `messages` resource.
 */
export async function generateWithMessages<T>(
  messages: Anthropic["messages"],
  opts: { model: string; effort: Effort; provider: string },
  req: JsonRequest<T>,
): Promise<T> {
  let response: Awaited<ReturnType<Anthropic["messages"]["parse"]>>;
  try {
    response = await messages.parse({
      model: opts.model,
      max_tokens: req.maxTokens ?? 16000,
      system: req.system,
      messages: [{ role: "user", content: req.user }],
      output_config: {
        // The schema is only known at runtime, so the helper's static typing is bypassed;
        // the output is validated with valibot below.
        format: jsonSchemaOutputFormat(
          outputJsonSchema(req.schema) as Parameters<typeof jsonSchemaOutputFormat>[0],
        ),
        ...(opts.effort ? { effort: opts.effort } : {}),
      },
    });
  } catch (e) {
    if (e instanceof BadRequestError) {
      throw new LlmError(`${opts.provider} rejected the request: ${e.message}`, "config");
    }
    if (e instanceof AuthenticationError || e instanceof PermissionDeniedError) {
      throw new LlmError(`${opts.provider} authentication failed: ${e.message}`, "config");
    }
    if (e instanceof APIError) {
      throw new LlmError(`${opts.provider} API error ${e.status}: ${e.message}`, "unavailable");
    }
    throw new LlmError(`${opts.provider} request failed: ${(e as Error).message}`, "unavailable");
  }
  if (response.stop_reason === "refusal") {
    throw new LlmError("model declined the request", "refused");
  }
  if (response.stop_reason === "max_tokens") {
    throw new LlmError("model output was cut off at max_tokens", "invalid_output");
  }
  const parsed = v.safeParse(req.schema, response.parsed_output);
  if (!parsed.success) {
    throw new LlmError(
      `model output failed schema validation: ${v.summarize(parsed.issues)}`,
      "invalid_output",
    );
  }
  return parsed.output;
}

/** Claude via the official SDK, using structured outputs for schema-valid JSON. */
export class AnthropicClient implements LlmClient {
  readonly id = "anthropic";
  readonly model: string;
  private readonly client: Anthropic;
  private readonly effort: Effort;

  constructor(config: AnthropicConfig, env: Record<string, string | undefined>) {
    const apiKey = env[config.api_key_secret];
    if (!apiKey)
      throw new LlmError(`environment variable ${config.api_key_secret} is not set`, "config");
    this.client = new Anthropic({ apiKey });
    this.model = config.model;
    this.effort = config.effort;
  }

  generateJson<T>(req: JsonRequest<T>): Promise<T> {
    return generateWithMessages(
      this.client.messages,
      { model: this.model, effort: this.effort, provider: "Anthropic" },
      req,
    );
  }
}
