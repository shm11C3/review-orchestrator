import * as v from "valibot";
import type { LlmConfig } from "../policy/schema.js";
import {
  extractJson,
  type JsonRequest,
  type LlmClient,
  LlmError,
  outputJsonSchema,
} from "./client.js";

type OpenAiCompatibleConfig = Extract<LlmConfig, { adapter: "openai-compatible" }>;

const responseSchema = v.object({
  choices: v.pipe(
    v.array(
      v.object({
        message: v.object({ content: v.nullable(v.string()) }),
        finish_reason: v.nullish(v.string()),
      }),
    ),
    v.minLength(1),
  ),
});

/**
 * Any endpoint that speaks the OpenAI chat completions format (Cloudflare Workers AI,
 * OpenAI, local servers). Used for non-Claude providers; Claude goes through the
 * official SDK in anthropic.ts.
 */
export class OpenAiCompatibleClient implements LlmClient {
  readonly id = "openai-compatible";
  readonly model: string;
  private readonly baseUrl: string;
  private readonly apiKey: string;

  constructor(
    config: OpenAiCompatibleConfig,
    env: Record<string, string | undefined>,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    const apiKey = env[config.api_key_secret];
    if (!apiKey)
      throw new LlmError(`environment variable ${config.api_key_secret} is not set`, "config");
    this.apiKey = apiKey;
    this.model = config.model;
    this.baseUrl = config.base_url.replace(/\/+$/, "");
  }

  async generateJson<T>(req: JsonRequest<T>): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${this.apiKey}` },
        body: JSON.stringify({
          model: this.model,
          max_tokens: req.maxTokens ?? 4096,
          response_format: { type: "json_object" },
          messages: [
            {
              role: "system",
              content: `${req.system}\n\nRespond with a single JSON object matching this JSON Schema:\n${JSON.stringify(outputJsonSchema(req.schema))}`,
            },
            { role: "user", content: req.user },
          ],
        }),
        signal: AbortSignal.timeout(120_000),
      });
    } catch (e) {
      throw new LlmError(`request failed: ${(e as Error).message}`, "unavailable");
    }
    if (!res.ok) {
      const kind =
        res.status === 401 || res.status === 403 || res.status === 400 ? "config" : "unavailable";
      throw new LlmError(`HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`, kind);
    }
    const body = v.safeParse(responseSchema, await res.json());
    if (!body.success) throw new LlmError("unexpected response shape", "invalid_output");
    const choice = body.output.choices[0];
    if (choice?.finish_reason === "length") {
      throw new LlmError("model output was cut off", "invalid_output");
    }
    const parsed = v.safeParse(req.schema, extractJson(choice?.message.content ?? ""));
    if (!parsed.success) {
      throw new LlmError(
        `model output failed schema validation: ${v.summarize(parsed.issues)}`,
        "invalid_output",
      );
    }
    return parsed.output;
  }
}
