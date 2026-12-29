import * as v from "valibot";
import type { DecisionModelConfig } from "../policy/schema.js";
import type { TokenUsage } from "../core/types.js";
import { LlmError } from "./client.js";

/** Pick one of a fixed set of options. The model sees the option keys and descriptions. */
export interface ChoiceQuestion {
  type: "choice";
  instructions: string;
  options: Record<string, string>;
}

/** The probability that a statement holds. */
export interface YesNoQuestion {
  type: "yes_no";
  instructions: string;
}

export type DecisionQuestion = ChoiceQuestion | YesNoQuestion;

export type DecisionAnswer =
  | { type: "choice"; probabilities: Record<string, number> }
  | { type: "yes_no"; probability: number };

export interface DecisionRequest {
  /** Shared evidence for every question. Never instructions. */
  input: string;
  /** By name. The model does not see the names. */
  questions: Record<string, DecisionQuestion>;
  onUsage?: (usage: TokenUsage) => void;
}

/**
 * A model that answers closed questions with probabilities instead of writing text. It
 * gives no reasons, so it is a first pass before an LLM, not a replacement for one.
 */
export interface DecisionClient {
  readonly model: string;
  /** One answer per question, under the same name; throws LlmError otherwise. */
  answer(req: DecisionRequest): Promise<Record<string, DecisionAnswer>>;
}

const GEMINI_DECISIONS_URL = "https://generativelanguage.googleapis.com/v1beta/decisions";

const probability = v.pipe(v.number(), v.minValue(0), v.maxValue(1));

const responseSchema = v.object({
  answers: v.record(
    v.string(),
    v.variant("type", [
      v.object({ type: v.literal("choice"), probabilities: v.record(v.string(), probability) }),
      v.object({ type: v.literal("noul"), noul: probability }),
    ]),
  ),
  usage: v.nullish(v.object({ total_input_tokens: v.nullish(v.number()) })),
});

/** Gemini Decisions API (https://ai.google.dev/gemini-api/docs/decisions-api). */
export class GeminiDecisionClient implements DecisionClient {
  readonly model: string;
  private readonly apiKey: string;

  constructor(
    config: DecisionModelConfig,
    env: Record<string, string | undefined>,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    const apiKey = env[config.api_key_secret];
    if (!apiKey)
      throw new LlmError(`environment variable ${config.api_key_secret} is not set`, "config");
    this.apiKey = apiKey;
    this.model = config.model;
  }

  async answer(req: DecisionRequest): Promise<Record<string, DecisionAnswer>> {
    const questions = Object.fromEntries(
      Object.entries(req.questions).map(([name, q]) => [
        name,
        q.type === "choice"
          ? { type: "choice", instructions: q.instructions, criteria: q.options }
          : { type: "noul", instructions: q.instructions },
      ]),
    );
    let status: number;
    let text: string;
    try {
      const res = await this.fetchImpl(GEMINI_DECISIONS_URL, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": this.apiKey },
        body: JSON.stringify({ model: this.model, input: req.input, questions }),
        signal: AbortSignal.timeout(30_000),
      });
      status = res.status;
      text = await res.text();
    } catch (e) {
      throw new LlmError(`request failed: ${(e as Error).message}`, "unavailable");
    }
    if (status < 200 || status >= 300) {
      const kind = [400, 401, 403, 404].includes(status) ? "config" : "unavailable";
      throw new LlmError(`HTTP ${status}: ${text.slice(0, 300)}`, kind);
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new LlmError("response is not JSON", "invalid_output");
    }
    const body = v.safeParse(responseSchema, json);
    if (!body.success) throw new LlmError("unexpected response shape", "invalid_output");
    const inputTokens = body.output.usage?.total_input_tokens;
    if (typeof inputTokens === "number") {
      req.onUsage?.({
        inputTokens,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        calls: 1,
      });
    }
    const out: Record<string, DecisionAnswer> = {};
    for (const [name, q] of Object.entries(req.questions)) {
      const a = body.output.answers[name];
      if (q.type === "choice" && a?.type === "choice") {
        out[name] = { type: "choice", probabilities: a.probabilities };
      } else if (q.type === "yes_no" && a?.type === "noul") {
        out[name] = { type: "yes_no", probability: a.noul };
      } else {
        throw new LlmError(`no usable answer for "${name}"`, "invalid_output");
      }
    }
    return out;
  }
}

export type DecisionClientFactory = (config: DecisionModelConfig) => DecisionClient;
