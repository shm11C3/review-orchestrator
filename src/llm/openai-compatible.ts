import { randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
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

type OpenAiCompatibleConfig = Extract<LlmConfig, { adapter: "openai-compatible" }>;

const DEFAULT_TIMEOUT_SECONDS = 120;
const DEFAULT_OUTPUT_TOKENS = 4096;
/** A turn that calls tools also holds the model's reasoning. */
const DEFAULT_TOOL_TURN_TOKENS = 16_000;
/** Source code has about 3 to 4 characters per token; the low end keeps a margin. */
const CHARS_PER_TOKEN = 3;
/** No real text has this many: the server has dropped part of the prompt. */
const CUT_CHARS_PER_TOKEN = 10;
/** The longest result of a review tool. It is known only after the call, which counts as a read. */
const MAX_RESULT_TOKENS = 60_000 / CHARS_PER_TOKEN;

const toolCallSchema = v.looseObject({
  id: v.nullish(v.string()),
  // A string by the format; some servers send the object itself.
  function: v.looseObject({ name: v.string(), arguments: v.optional(v.unknown()) }),
});
const responseSchema = v.object({
  choices: v.pipe(
    v.array(
      v.object({
        message: v.looseObject({
          content: v.nullish(v.string()),
          tool_calls: v.nullish(v.array(toolCallSchema)),
        }),
        finish_reason: v.nullish(v.string()),
      }),
    ),
    v.minLength(1),
  ),
  usage: v.nullish(
    v.object({
      prompt_tokens: v.nullish(v.number()),
      completion_tokens: v.nullish(v.number()),
      prompt_tokens_details: v.nullish(v.object({ cached_tokens: v.nullish(v.number()) })),
    }),
  ),
});

type Message = Record<string, unknown>;
interface Turn {
  message: v.InferOutput<typeof responseSchema>["choices"][number]["message"];
  /** Tokens of the conversation so far, this answer included. */
  used: number;
}

/**
 * A POST without the limit of `fetch` in Node, which gives up when the response has not
 * begun after five minutes: a model on one's own machine may take longer for one answer.
 */
export const patientFetch = ((url: string, init: RequestInit) =>
  new Promise<Response>((resolve, reject) => {
    const send = url.startsWith("https:") ? httpsRequest : httpRequest;
    const body = Buffer.from(init.body as string);
    const req = send(
      url,
      {
        method: init.method,
        headers: { ...(init.headers as Record<string, string>), "content-length": body.length },
        ...(init.signal ? { signal: init.signal } : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (d: Buffer) => chunks.push(d));
        res.on("error", reject);
        res.on("end", () =>
          resolve(new Response(Buffer.concat(chunks), { status: res.statusCode ?? 500 })),
        );
      },
    );
    req.on("error", reject);
    req.end(body);
  })) as typeof fetch;

/**
 * Any endpoint that speaks the OpenAI chat completions format (Cloudflare Workers AI,
 * OpenAI, local servers). Used for non-Claude providers; Claude goes through the
 * official SDK in anthropic.ts.
 */
export class OpenAiCompatibleClient implements LlmClient {
  readonly id = "openai-compatible";
  readonly model: string;
  /** Only with `tool_calls: true`: not every server and model can do it (ADR 0034). */
  readonly generateJsonWithTools?: NonNullable<LlmClient["generateJsonWithTools"]>;
  private readonly baseUrl: string;
  private readonly apiKey: string | undefined;
  private readonly fetchImpl: typeof fetch;

  constructor(
    private readonly config: OpenAiCompatibleConfig,
    env: Record<string, string | undefined>,
    fetchImpl?: typeof fetch,
  ) {
    if (config.api_key_secret) {
      this.apiKey = env[config.api_key_secret];
      if (!this.apiKey) {
        throw new LlmError(`environment variable ${config.api_key_secret} is not set`, "config");
      }
    }
    this.model = config.model;
    this.baseUrl = config.base_url.replace(/\/+$/, "");
    this.fetchImpl = fetchImpl ?? (config.timeout_seconds ? patientFetch : fetch);
    if (config.tool_calls) this.generateJsonWithTools = (...args) => this.withTools(...args);
  }

  async generateJson<T>(req: JsonRequest<T>): Promise<T> {
    const { message } = await this.complete(
      req,
      this.opening(req),
      { response_format: { type: "json_object" } },
      req.maxTokens ?? DEFAULT_OUTPUT_TOKENS,
    );
    return parseAnswer(req, message.content);
  }

  /**
   * The turns that may call tools do not ask for JSON output: many servers then force the
   * whole answer into the schema, and the model silently stops calling tools. An answer that
   * is not valid JSON is asked for once more, with JSON output and without tools.
   */
  private async withTools<T>(
    req: JsonRequest<T>,
    tools: readonly LlmTool[],
    handlers: ToolHandlers,
    budget: ToolLoopBudget,
  ): Promise<T> {
    const history = this.opening(req);
    const toolParams = tools.map((t) => ({
      type: "function",
      function: { name: t.name, description: t.description, parameters: t.inputSchema },
    }));
    const maxTokens = req.maxTokens ?? DEFAULT_TOOL_TURN_TOKENS;
    const limit = this.config.context_tokens;
    // Cloudflare caches a prompt on one instance; this sends every turn to the same one.
    const headers: Record<string, string> = this.baseUrl.startsWith("https://api.cloudflare.com/")
      ? { "x-session-affinity": randomUUID() }
      : {};
    let problem = "";
    for (let turn = 0; turn < budget.maxTurns - 1; turn++) {
      const { message, used } = await this.complete(
        req,
        history,
        { tools: toolParams, tool_choice: "auto" },
        maxTokens,
        headers,
      );
      const calls = message.tool_calls ?? [];
      if (calls.length > 0) {
        const named = calls.map((c, i) => ({
          ...c,
          id: c.id || `call_${turn}_${i}`,
          type: "function",
          function: { ...c.function, arguments: argumentText(c.function.arguments) },
        }));
        history.push({ ...message, role: "assistant", tool_calls: named });
        let room = limit ? limit - used - this.outputTokens(maxTokens) : Number.POSITIVE_INFINITY;
        for (const c of named) {
          // Checked before the call: what a tool returned counts as read by the model.
          const text =
            room < MAX_RESULT_TOKENS
              ? "The context is full, so this was not read. Give your final answer now."
              : await callTool(handlers, c.function);
          room -= text.length / CHARS_PER_TOKEN;
          history.push({ role: "tool", tool_call_id: c.id, content: text });
        }
        continue;
      }
      const roomForMore = !limit || used + this.outputTokens(maxTokens) + MAX_RESULT_TOKENS < limit;
      const followUp =
        roomForMore && turn < budget.maxTurns - 2 && message.content
          ? budget.onAnswer?.()
          : undefined;
      history.push({ role: "assistant", content: message.content ?? "" });
      if (followUp !== undefined) {
        history.push({ role: "user", content: followUp });
        continue;
      }
      try {
        return parseAnswer(req, message.content);
      } catch (e) {
        problem = `That answer cannot be used: ${(e as Error).message}\n`;
        break;
      }
    }
    history.push({
      role: "user",
      content: `${problem}Give your final answer now, as the single JSON object described above.`,
    });
    const { message } = await this.complete(
      req,
      history,
      { tools: toolParams, tool_choice: "none", response_format: { type: "json_object" } },
      maxTokens,
      headers,
    );
    return parseAnswer(req, message.content);
  }

  private opening(req: JsonRequest<unknown>): Message[] {
    return [
      {
        role: "system",
        content: `${req.system}\n\nRespond with a single JSON object matching this JSON Schema:\n${JSON.stringify(outputJsonSchema(req.schema))}`,
      },
      { role: "user", content: req.user },
    ];
  }

  private outputTokens(asked: number): number {
    return this.config.max_output_tokens ?? asked;
  }

  private async complete(
    req: JsonRequest<unknown>,
    messages: readonly Message[],
    options: Record<string, unknown>,
    maxTokens: number,
    headers: Record<string, string> = {},
  ): Promise<Turn> {
    const chars = JSON.stringify(messages).length;
    const output = this.outputTokens(maxTokens);
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...headers,
          ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
        },
        body: JSON.stringify({
          model: this.model,
          max_tokens: output,
          ...(this.config.reasoning_effort
            ? { reasoning_effort: this.config.reasoning_effort }
            : {}),
          ...options,
          messages,
        }),
        signal: AbortSignal.timeout(
          (this.config.timeout_seconds ?? DEFAULT_TIMEOUT_SECONDS) * 1000,
        ),
      });
    } catch (e) {
      // `fetch` says only "fetch failed"; what happened is in the cause.
      const cause = ((e as Error).cause as { code?: string } | undefined)?.code;
      throw new LlmError(
        `request failed: ${(e as Error).message}${cause ? ` (${cause})` : ""}`,
        "unavailable",
      );
    }
    if (!res.ok) {
      const kind =
        res.status === 401 || res.status === 403 || res.status === 400 ? "config" : "unavailable";
      throw new LlmError(`HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`, kind);
    }
    const body = v.safeParse(responseSchema, await res.json());
    if (!body.success) throw new LlmError("unexpected response shape", "invalid_output");
    const usage = body.output.usage;
    if (usage) {
      const cached = usage.prompt_tokens_details?.cached_tokens ?? 0;
      // prompt_tokens includes the cached part; report the rest as plain input.
      req.onUsage?.({
        inputTokens: Math.max((usage.prompt_tokens ?? 0) - cached, 0),
        outputTokens: usage.completion_tokens ?? 0,
        cacheReadTokens: cached,
        cacheWriteTokens: 0,
        calls: 1,
      });
    }
    const prompt = usage?.prompt_tokens ?? undefined;
    // Ollama drops the start of a prompt that is too long and answers anyway. A review of
    // text the model never saw must not count.
    if (this.config.context_tokens && prompt && prompt * CUT_CHARS_PER_TOKEN < chars) {
      throw new LlmError(
        `the server read only ${prompt} tokens of ${chars} characters: start it with a context of ${this.config.context_tokens} tokens`,
        "config",
      );
    }
    const choice = body.output.choices[0];
    if (!choice || choice.finish_reason === "length") {
      throw new LlmError("model output was cut off", "invalid_output");
    }
    return {
      message: choice.message,
      used: (prompt ?? chars / CHARS_PER_TOKEN) + (usage?.completion_tokens ?? 0),
    };
  }
}

const argumentText = (args: unknown): string =>
  typeof args === "string" ? args : JSON.stringify(args ?? {});

async function callTool(
  handlers: ToolHandlers,
  call: { name: string; arguments: string },
): Promise<string> {
  const handler = Object.hasOwn(handlers, call.name) ? handlers[call.name] : undefined;
  if (!handler) return `Unknown tool "${call.name}".`;
  let input: unknown;
  try {
    input = JSON.parse(call.arguments || "{}");
  } catch {
    return "The arguments are not valid JSON.";
  }
  try {
    return (await handler(input)).text;
  } catch (e) {
    return `Tool failed: ${(e as Error).message}`;
  }
}

function parseAnswer<T>(req: JsonRequest<T>, content: string | null | undefined): T {
  const parsed = v.safeParse(req.schema, extractJson(content ?? ""));
  if (!parsed.success) {
    throw new LlmError(
      `model output failed schema validation: ${v.summarize(parsed.issues)}`,
      "invalid_output",
    );
  }
  return parsed.output;
}
