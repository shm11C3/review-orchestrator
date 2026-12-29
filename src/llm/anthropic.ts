import Anthropic, {
  APIError,
  AuthenticationError,
  BadRequestError,
  PermissionDeniedError,
} from "@anthropic-ai/sdk";
import { jsonSchemaOutputFormat } from "@anthropic-ai/sdk/helpers/json-schema";
import * as v from "valibot";
import type { LlmConfig } from "../policy/schema.js";
import {
  extractJson,
  type JsonRequest,
  type LlmClient,
  LlmError,
  type LlmTool,
  outputJsonSchema,
  type ToolHandlers,
  type ToolLoopBudget,
} from "./client.js";

type AnthropicSdkConfig = NonNullable<
  NonNullable<ConstructorParameters<typeof Anthropic>[0]>["config"]
>;
type AnthropicConfig = Extract<LlmConfig, { adapter: "anthropic" }>;

type Effort = AnthropicConfig["effort"];

/**
 * Options shared by both helpers. `promptCache` sends the top-level
 * `cache_control: { type: "ephemeral" }` (automatic prompt caching: the API places the
 * breakpoint on the last cacheable block, so each turn of a tool loop reads the earlier
 * turns' prefix from the cache). True for the Claude API; false for Bedrock, where the
 * installed SDK does not document the parameter.
 */
interface MessagesOptions {
  model: string;
  effort: Effort;
  provider: string;
  promptCache: boolean;
}

const CACHE_CONTROL = { type: "ephemeral" } as const;

/** One call's usage in the provider-neutral shape; null counters are 0. */
function reportUsage(
  usage: Anthropic.Messages.Usage | undefined,
  onUsage: JsonRequest<unknown>["onUsage"],
): void {
  if (!usage || !onUsage) return;
  onUsage({
    inputTokens: usage.input_tokens ?? 0,
    outputTokens: usage.output_tokens ?? 0,
    cacheReadTokens: usage.cache_read_input_tokens ?? 0,
    cacheWriteTokens: usage.cache_creation_input_tokens ?? 0,
    calls: 1,
  });
}

function apiError(e: unknown, provider: string): LlmError {
  if (e instanceof BadRequestError) {
    return new LlmError(`${provider} rejected the request: ${e.message}`, "config");
  }
  if (e instanceof AuthenticationError || e instanceof PermissionDeniedError) {
    return new LlmError(`${provider} authentication failed: ${e.message}`, "config");
  }
  if (e instanceof APIError) {
    return new LlmError(`${provider} API error ${e.status}: ${e.message}`, "unavailable");
  }
  return new LlmError(`${provider} request failed: ${(e as Error).message}`, "unavailable");
}

/**
 * One structured-output call on an Anthropic Messages client. Shared by the Claude API
 * client and the Amazon Bedrock client, which expose the same `messages` resource.
 */
export async function generateWithMessages<T>(
  messages: Anthropic["messages"],
  opts: MessagesOptions,
  req: JsonRequest<T>,
): Promise<T> {
  // `messages.create`, not `messages.parse`: parse throws on a JSON answer cut off at
  // max_tokens before the usage of that billed call can be read. The text is parsed and
  // validated here instead, as in the tool loop.
  let response: Anthropic.Messages.Message;
  try {
    response = await messages.create({
      model: opts.model,
      max_tokens: req.maxTokens ?? 16000,
      system: req.system,
      messages: [{ role: "user", content: req.user }],
      ...(opts.promptCache ? { cache_control: CACHE_CONTROL } : {}),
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
    throw apiError(e, opts.provider);
  }
  reportUsage(response.usage, req.onUsage);
  if (response.stop_reason === "refusal") {
    throw new LlmError("model declined the request", "refused");
  }
  if (response.stop_reason === "max_tokens") {
    throw new LlmError("model output was cut off at max_tokens", "invalid_output");
  }
  const text = response.content.flatMap((blk) => (blk.type === "text" ? [blk.text] : [])).join("");
  const parsed = v.safeParse(req.schema, extractJson(text));
  if (!parsed.success) {
    throw new LlmError(
      `model output failed schema validation: ${v.summarize(parsed.issues)}`,
      "invalid_output",
    );
  }
  return parsed.output;
}

/**
 * Structured output with a manual tool loop on the Messages API. Every turn is a
 * `messages.create` with the tools, `tool_choice: auto`, and `output_config.format` set to
 * the answer schema: while the model calls tools (`stop_reason: tool_use`) the format does
 * not apply, and the turn that ends (`end_turn`) is schema-constrained JSON, so no
 * separate "final" call is needed. A final call without tools is not an option: the API
 * rejects a conversation that holds tool_use blocks when `tools` is absent.
 *
 * Tool calls run one at a time, in order, so a handler's budget is deterministic. The
 * assistant turn is sent back unchanged (the API needs its tool_use blocks), then one user
 * turn with a tool_result for each call. `budget.maxTurns` caps the loop: a model that keeps
 * calling tools after the handlers told it to conclude ends in an error, not a hang.
 */
export async function generateWithMessagesAndTools<T>(
  messages: Anthropic["messages"],
  opts: MessagesOptions,
  req: JsonRequest<T>,
  tools: readonly LlmTool[],
  handlers: ToolHandlers,
  budget: ToolLoopBudget,
): Promise<T> {
  const history: Anthropic.Messages.MessageParam[] = [{ role: "user", content: req.user }];
  const toolParams: Anthropic.Messages.Tool[] = tools.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.inputSchema as Anthropic.Messages.Tool["input_schema"],
  }));
  const outputConfig = {
    format: jsonSchemaOutputFormat(
      outputJsonSchema(req.schema) as Parameters<typeof jsonSchemaOutputFormat>[0],
    ),
    ...(opts.effort ? { effort: opts.effort } : {}),
  };
  for (let turn = 0; turn < budget.maxTurns; turn++) {
    let response: Anthropic.Messages.Message;
    try {
      response = await messages.create({
        model: opts.model,
        max_tokens: req.maxTokens ?? 16000,
        system: req.system,
        messages: history,
        tools: toolParams,
        tool_choice: { type: "auto" },
        ...(opts.promptCache ? { cache_control: CACHE_CONTROL } : {}),
        output_config: outputConfig,
      });
    } catch (e) {
      throw apiError(e, opts.provider);
    }
    reportUsage(response.usage, req.onUsage);
    if (response.stop_reason === "refusal") {
      throw new LlmError("model declined the request", "refused");
    }
    if (response.stop_reason === "max_tokens") {
      throw new LlmError("model output was cut off at max_tokens", "invalid_output");
    }
    if (response.stop_reason === "tool_use" || response.stop_reason === "pause_turn") {
      history.push({
        role: "assistant",
        content: response.content as Anthropic.Messages.ContentBlockParam[],
      });
      const results: Anthropic.Messages.ToolResultBlockParam[] = [];
      for (const block of response.content) {
        if (block.type !== "tool_use") continue;
        const handler = Object.hasOwn(handlers, block.name) ? handlers[block.name] : undefined;
        if (!handler) {
          results.push({
            type: "tool_result",
            tool_use_id: block.id,
            content: `Unknown tool "${block.name}".`,
            is_error: true,
          });
          continue;
        }
        let out: Awaited<ReturnType<typeof handler>>;
        try {
          out = await handler(block.input);
        } catch (e) {
          out = { text: `Tool failed: ${(e as Error).message}`, isError: true };
        }
        results.push({
          type: "tool_result",
          tool_use_id: block.id,
          content: out.text,
          ...(out.isError ? { is_error: true } : {}),
        });
      }
      // A paused turn carries no tool calls: send it back as it is to let the model go on.
      if (results.length > 0) history.push({ role: "user", content: results });
      continue;
    }
    const followUp =
      turn < budget.maxTurns - 1 && response.content.length > 0 ? budget.onAnswer?.() : undefined;
    if (followUp !== undefined) {
      history.push(
        {
          role: "assistant",
          content: response.content as Anthropic.Messages.ContentBlockParam[],
        },
        { role: "user", content: followUp },
      );
      continue;
    }
    const text = response.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
    const parsed = v.safeParse(req.schema, extractJson(text));
    if (!parsed.success) {
      throw new LlmError(
        `model output failed schema validation: ${v.summarize(parsed.issues)}`,
        "invalid_output",
      );
    }
    return parsed.output;
  }
  throw new LlmError(
    `the model did not finish within ${budget.maxTurns} turns of tool use`,
    "invalid_output",
  );
}

/**
 * Workload Identity Federation settings from `env`, or null when they are incomplete.
 * Passed to the SDK through its public `config` option, so the IDs come from `env` even
 * where it is not `process.env`. The SDK supports only a token file in `config`; a token
 * given as the value ANTHROPIC_IDENTITY_TOKEN is read by the SDK from `process.env`, so
 * that form works only where `env` is `process.env` (the Action, a Node server).
 */
function federationConfig(env: Record<string, string | undefined>): AnthropicSdkConfig | null {
  const ruleId = env.ANTHROPIC_FEDERATION_RULE_ID;
  const organizationId = env.ANTHROPIC_ORGANIZATION_ID;
  const tokenFile = env.ANTHROPIC_IDENTITY_TOKEN_FILE;
  if (!ruleId || !organizationId || !(tokenFile || env.ANTHROPIC_IDENTITY_TOKEN)) return null;
  return {
    organization_id: organizationId,
    ...(env.ANTHROPIC_WORKSPACE_ID ? { workspace_id: env.ANTHROPIC_WORKSPACE_ID } : {}),
    authentication: {
      type: "oidc_federation",
      federation_rule_id: ruleId,
      ...(env.ANTHROPIC_SERVICE_ACCOUNT_ID
        ? { service_account_id: env.ANTHROPIC_SERVICE_ACCOUNT_ID }
        : {}),
      ...(tokenFile ? { identity_token: { source: "file" as const, path: tokenFile } } : {}),
    },
  };
}

/**
 * One SDK client per federation setting, shared by every reviewer and triage in the
 * process. Anthropic rejects a second exchange of the same GitHub OIDC token
 * (`jti_reused`), so separate clients, each with its own token cache, made every Claude
 * call after the first fail. A shared client exchanges once and reuses the access token.
 */
const federatedClients = new Map<string, Anthropic>();

function federatedClient(config: AnthropicSdkConfig): Anthropic {
  const key = JSON.stringify(config);
  let client = federatedClients.get(key);
  if (!client) {
    client = new Anthropic({ config });
    federatedClients.set(key, client);
  }
  return client;
}

/** For tests: forget the shared federated clients. */
export function resetFederatedClients(): void {
  federatedClients.clear();
}

/** Claude via the official SDK, using structured outputs for schema-valid JSON. */
export class AnthropicClient implements LlmClient {
  readonly id = "anthropic";
  readonly model: string;
  private readonly client: Anthropic;
  private readonly effort: Effort;

  constructor(config: AnthropicConfig, env: Record<string, string | undefined>) {
    const apiKey = env[config.api_key_secret];
    if (apiKey) {
      this.client = new Anthropic({ apiKey });
    } else {
      const federated = federationConfig(env);
      if (!federated) {
        throw new LlmError(
          `no Claude credential: set ${config.api_key_secret}, or the workload identity federation variables ANTHROPIC_FEDERATION_RULE_ID, ANTHROPIC_ORGANIZATION_ID and ANTHROPIC_IDENTITY_TOKEN (or ANTHROPIC_IDENTITY_TOKEN_FILE)`,
          "config",
        );
      }
      try {
        this.client = federatedClient(federated);
      } catch (e) {
        // For example a token given by value while `env` is not `process.env`.
        throw new LlmError(
          `Claude workload identity federation is misconfigured: ${(e as Error).message}`,
          "config",
        );
      }
    }
    this.model = config.model;
    this.effort = config.effort;
  }

  /**
   * Counts the input tokens of a message on the configured model, with the same credential
   * as a review. Anthropic's token-counting endpoint creates no message and is not billed
   * (it is only rate limited), so it verifies authentication at no cost.
   */
  async countTokens(text: string): Promise<number> {
    const { input_tokens } = await this.client.messages.countTokens({
      model: this.model,
      messages: [{ role: "user", content: text }],
    });
    return input_tokens;
  }

  generateJson<T>(req: JsonRequest<T>): Promise<T> {
    // A single call is not repeated, so caching would only add the cache-write surcharge
    // (1.25x input) with no later read to pay for it. The tool loop below resends its
    // prefix every turn, which is where caching saves.
    return generateWithMessages(
      this.client.messages,
      { model: this.model, effort: this.effort, provider: "Anthropic", promptCache: false },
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
      { model: this.model, effort: this.effort, provider: "Anthropic", promptCache: true },
      req,
      tools,
      handlers,
      budget,
    );
  }
}
