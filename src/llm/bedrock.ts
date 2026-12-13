import { AnthropicBedrockMantle } from "@anthropic-ai/bedrock-sdk";
import type { LlmConfig } from "../policy/schema.js";
import { generateWithMessages, generateWithMessagesAndTools } from "./anthropic.js";
import {
  type JsonRequest,
  type LlmClient,
  LlmError,
  type LlmTool,
  type ToolHandlers,
  type ToolLoopBudget,
} from "./client.js";

type BedrockConfig = Extract<LlmConfig, { adapter: "bedrock" }>;

/**
 * Claude on Amazon Bedrock through the official SDK's Mantle client (the Messages API on
 * `bedrock-mantle.{region}.api.aws`). No secret lives in the policy: credentials come
 * from the environment, in this order:
 *
 * 1. `AWS_BEARER_TOKEN_BEDROCK` (a Bedrock API key; works on Cloudflare Workers);
 * 2. `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` / `AWS_SESSION_TOKEN`, which
 *    `aws-actions/configure-aws-credentials` sets after assuming a role through
 *    GitHub's OIDC token;
 * 3. the default AWS credential chain (instance or task roles, profiles) on Node.
 *
 * They are read from the env object passed in rather than `process.env`, so the same
 * code works where `process.env` is not populated.
 */
export class BedrockClient implements LlmClient {
  readonly id = "bedrock";
  readonly model: string;
  private readonly client: AnthropicBedrockMantle;
  private readonly effort: BedrockConfig["effort"];

  constructor(
    config: BedrockConfig,
    env: Record<string, string | undefined>,
    fetchImpl?: typeof fetch,
  ) {
    const awsRegion = config.region ?? env.AWS_REGION ?? env.AWS_DEFAULT_REGION;
    if (!awsRegion) {
      throw new LlmError("set region in the policy, or AWS_REGION in the environment", "config");
    }
    const bearer = env.AWS_BEARER_TOKEN_BEDROCK;
    const keys =
      env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY
        ? {
            awsAccessKey: env.AWS_ACCESS_KEY_ID,
            awsSecretAccessKey: env.AWS_SECRET_ACCESS_KEY,
            ...(env.AWS_SESSION_TOKEN ? { awsSessionToken: env.AWS_SESSION_TOKEN } : {}),
          }
        : {};
    this.client = new AnthropicBedrockMantle({
      awsRegion,
      // null: do not fall back to process.env for the bearer token; we read env above.
      apiKey: bearer ?? null,
      ...(bearer ? {} : keys),
      ...(fetchImpl ? { fetch: fetchImpl } : {}),
      maxRetries: 0,
    });
    this.model = config.model;
    this.effort = config.effort;
  }

  generateJson<T>(req: JsonRequest<T>): Promise<T> {
    return generateWithMessages(
      this.client.messages,
      // promptCache is off: nothing in the installed @anthropic-ai/bedrock-sdk (types, README,
      // changelog) says the Mantle endpoint accepts the top-level `cache_control` parameter,
      // and an unsupported field would fail every review. Enable it once confirmed.
      { model: this.model, effort: this.effort, provider: "Amazon Bedrock", promptCache: false },
      req,
    );
  }

  generateJsonWithTools<T>(
    req: JsonRequest<T>,
    tools: readonly LlmTool[],
    handlers: ToolHandlers,
    budget: ToolLoopBudget,
  ): Promise<T> {
    return generateWithMessagesAndTools(
      this.client.messages,
      // promptCache is off: nothing in the installed @anthropic-ai/bedrock-sdk (types, README,
      // changelog) says the Mantle endpoint accepts the top-level `cache_control` parameter,
      // and an unsupported field would fail every review. Enable it once confirmed.
      { model: this.model, effort: this.effort, provider: "Amazon Bedrock", promptCache: false },
      req,
      tools,
      handlers,
      budget,
    );
  }
}
