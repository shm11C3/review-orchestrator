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

type AnthropicSdkConfig = NonNullable<
  NonNullable<ConstructorParameters<typeof Anthropic>[0]>["config"]
>;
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
    return generateWithMessages(
      this.client.messages,
      { model: this.model, effort: this.effort, provider: "Anthropic" },
      req,
    );
  }
}
