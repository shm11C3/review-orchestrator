import type Anthropic from "@anthropic-ai/sdk";
import * as v from "valibot";
import { describe, expect, it } from "vitest";
import { SelfReviewer } from "../src/adapters/self.js";
import type { RunContext } from "../src/adapters/types.js";
import { embedDecision, extractDecision, renderSummary } from "../src/core/decision.js";
import { buildReport, type DecisionRecord, renderReport } from "../src/core/report.js";
import { buildQuality, renderQuality } from "../src/core/reviewer-quality.js";
import { evaluateRules } from "../src/core/rules.js";
import type { Decision, TokenUsage } from "../src/core/types.js";
import {
  AnthropicClient,
  generateWithMessages,
  generateWithMessagesAndTools,
} from "../src/llm/anthropic.js";
import { BedrockClient } from "../src/llm/bedrock.js";
import { OpenAiCompatibleClient } from "../src/llm/openai-compatible.js";
import { runTriage, triageOutputSchema } from "../src/triage/index.js";
import { ABOUT, FakeGitHub, FakeLlm, file, prContext, REPO } from "./fakes.js";
import { fixturePolicy } from "./policy-fixture.js";

const schema = v.object({ answer: v.string() });
const baseReq = { about: ABOUT, system: "sys", user: "go", schema, schemaName: "x" };
const opts = { model: "m", effort: "high" as const, provider: "Anthropic", promptCache: true };
const tools = [
  { name: "read_file", description: "d", inputSchema: { type: "object", properties: {} } },
];

type Params = Parameters<Anthropic["messages"]["create"]>[0];

const usage = (
  input: number,
  output: number,
  read: number | null,
  write: number | null,
): Record<string, unknown> => ({
  input_tokens: input,
  output_tokens: output,
  cache_read_input_tokens: read,
  cache_creation_input_tokens: write,
});

const toolTurn = (id: string, u: Record<string, unknown>) => ({
  stop_reason: "tool_use",
  content: [{ type: "tool_use", id, name: "read_file", input: {} }],
  usage: u,
});
const finalTurn = (u: Record<string, unknown>) => ({
  stop_reason: "end_turn",
  content: [{ type: "text", text: '{"answer":"ok"}' }],
  usage: u,
});

function fakeMessages(responses: unknown[]) {
  const requests: Params[] = [];
  let i = 0;
  const respond = async (p: Params) => {
    requests.push({ ...p, messages: [...p.messages] });
    return responses[i++];
  };
  // Only `create`: the helpers must not use `parse`, which throws on a cut-off answer.
  const messages = { create: respond } as unknown as Anthropic["messages"];
  return { messages, requests };
}

const prefix = (r: Params) =>
  JSON.stringify({
    model: r.model,
    system: r.system,
    tools: r.tools,
    tool_choice: r.tool_choice,
    output_config: r.output_config,
    max_tokens: r.max_tokens,
    first: r.messages[0],
  });

const reply = (extra: Record<string, unknown>) =>
  (async () =>
    new Response(
      JSON.stringify({
        choices: [{ message: { content: '{"answer":"ok"}' }, finish_reason: "stop" }],
        ...extra,
      }),
      { status: 200 },
    )) as unknown as typeof fetch;

const sumOf = (): { seen: TokenUsage[]; onUsage: (u: TokenUsage) => void } => {
  const seen: TokenUsage[] = [];
  return { seen, onUsage: (u) => seen.push(u) };
};

describe("Anthropic prompt caching", () => {
  // Protects: a single structured call asks for automatic prompt caching, and only when the
  // client allows it.
  it("sends cache_control on a single call and omits it when promptCache is off", async () => {
    const on = fakeMessages([finalParsed()]);
    await generateWithMessages(on.messages, opts, baseReq);
    expect(on.requests[0]).toMatchObject({ cache_control: { type: "ephemeral" } });
    const off = fakeMessages([finalParsed()]);
    await generateWithMessages(off.messages, { ...opts, promptCache: false }, baseReq);
    expect(off.requests[0]).not.toHaveProperty("cache_control");
  });

  // Protects: every turn of the tool loop carries cache_control, and the part of the request
  // that forms the cached prefix (system, tools, tool_choice, output_config) is identical on
  // every turn, so turn N reads what turn N-1 wrote.
  it("sends cache_control on every tool-loop turn with an identical request prefix", async () => {
    const { messages, requests } = fakeMessages([
      toolTurn("t1", usage(1, 1, 0, 0)),
      toolTurn("t2", usage(1, 1, 0, 0)),
      finalTurn(usage(1, 1, 0, 0)),
    ]);
    await generateWithMessagesAndTools(
      messages,
      opts,
      baseReq,
      tools,
      { read_file: async () => ({ text: "x" }) },
      { maxTurns: 5 },
    );
    expect(requests).toHaveLength(3);
    for (const r of requests) {
      expect(r.cache_control).toEqual({ type: "ephemeral" });
      expect(prefix(r)).toBe(prefix(requests[0] as Params));
    }
    expect(requests.map((r) => r.messages.length)).toEqual([1, 3, 5]);
  });

  // Protects: the real Claude API client caches the tool loop, where the prefix is resent
  // every turn, and not single calls, where a cache write would never be read.
  it("AnthropicClient caches the tool loop but not single calls", async () => {
    const client = new AnthropicClient(
      {
        adapter: "anthropic",
        model: "m",
        api_key_secret: "KEY",
        max_patch_chars: 1000,
      } as ConstructorParameters<typeof AnthropicClient>[0],
      { KEY: "k" },
    );
    const single = fakeMessages([finalParsed()]);
    (client as unknown as { client: { messages: unknown } }).client.messages = single.messages;
    await client.generateJson(baseReq);
    expect(single.requests[0]).not.toHaveProperty("cache_control");
    const loop = fakeMessages([finalTurn(usage(1, 1, 0, 0))]);
    (client as unknown as { client: { messages: unknown } }).client.messages = loop.messages;
    await client.generateJsonWithTools(baseReq, tools, {}, { maxTurns: 2 });
    expect(loop.requests[0]).toMatchObject({ cache_control: { type: "ephemeral" } });
  });
});

function finalParsed() {
  return {
    stop_reason: "end_turn",
    content: [{ type: "text", text: '{"answer":"ok"}' }],
    usage: usage(5, 2, 0, 0),
  };
}

describe("Bedrock prompt caching", () => {
  // Protects: nothing in the installed Bedrock SDK confirms top-level cache_control, so it is
  // not sent there (an unsupported field would fail every review).
  it("does not send cache_control to Bedrock", async () => {
    const bodies: Record<string, unknown>[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(await new Request(input, init).text()));
      return new Response(
        JSON.stringify({
          id: "m",
          type: "message",
          role: "assistant",
          model: "x",
          content: [
            {
              type: "text",
              text: JSON.stringify({
                proposed_level: "L1",
                reasons: [],
                confidence: 1,
                requires_maintainer: false,
              }),
            },
          ],
          stop_reason: "end_turn",
          stop_sequence: null,
          usage: { input_tokens: 7, output_tokens: 3 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;
    const client = new BedrockClient(
      { adapter: "bedrock", model: "anthropic.claude-opus-5-5", max_patch_chars: 1000 },
      { AWS_ACCESS_KEY_ID: "a", AWS_SECRET_ACCESS_KEY: "b", AWS_REGION: "us-east-1" },
      fetchImpl,
    );
    const { seen, onUsage } = sumOf();
    const req = {
      about: ABOUT,
      system: "s",
      user: "u",
      schema: triageOutputSchema,
      schemaName: "triage",
    };
    await client.generateJson({ ...req, onUsage });
    await client.generateJsonWithTools({ ...req, onUsage }, tools, {}, { maxTurns: 2 });
    expect(bodies).toHaveLength(2);
    for (const b of bodies) expect(b).not.toHaveProperty("cache_control");
    // Usage is reported through Bedrock all the same; null cache counters (absent) are 0.
    expect(seen).toEqual([
      { inputTokens: 7, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0, calls: 1 },
      { inputTokens: 7, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0, calls: 1 },
    ]);
  });
});

describe("usage reporting", () => {
  // Protects: usage is reported once per API call (per tool-loop turn) with cache read and
  // write mapped to their own fields and null counters read as 0.
  it("reports each turn of a tool loop", async () => {
    const { messages } = fakeMessages([
      toolTurn("t1", usage(100, 10, null, 500)),
      finalTurn(usage(20, 30, 500, null)),
    ]);
    const { seen, onUsage } = sumOf();
    await generateWithMessagesAndTools(
      messages,
      opts,
      { ...baseReq, onUsage },
      tools,
      { read_file: async () => ({ text: "x" }) },
      { maxTurns: 5 },
    );
    expect(seen).toEqual([
      { inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 500, calls: 1 },
      { inputTokens: 20, outputTokens: 30, cacheReadTokens: 500, cacheWriteTokens: 0, calls: 1 },
    ]);
  });

  // Protects: a call that fails after the API answered (cut off at max_tokens, with half a
  // JSON answer that a parsing client would throw on) still has its usage recorded.
  it("reports usage of a call that is cut off at max_tokens", async () => {
    const { messages, requests } = fakeMessages([
      {
        stop_reason: "max_tokens",
        content: [{ type: "text", text: '{"answer":"o' }],
        usage: usage(9, 8, 0, 0),
      },
    ]);
    const { seen, onUsage } = sumOf();
    await expect(generateWithMessages(messages, opts, { ...baseReq, onUsage })).rejects.toThrow(
      /max_tokens/,
    );
    expect(seen).toHaveLength(1);
    expect(requests).toHaveLength(1);
  });

  // Protects: the OpenAI-compatible mapping: cached_tokens is the cache read (and is not
  // counted again as input), no cache write, and a response without usage reports nothing.
  it("maps openai-compatible usage and reports nothing without it", async () => {
    const config = {
      adapter: "openai-compatible" as const,
      model: "m",
      api_key_secret: "K",
      base_url: "https://x.test/v1",
      tool_calls: false,
      max_patch_chars: 1000,
    };
    const { seen, onUsage } = sumOf();
    await new OpenAiCompatibleClient(
      config,
      { K: "k" },
      reply({
        usage: {
          prompt_tokens: 1000,
          completion_tokens: 50,
          prompt_tokens_details: { cached_tokens: 800 },
        },
      }),
    ).generateJson({ ...baseReq, onUsage });
    expect(seen).toEqual([
      { inputTokens: 200, outputTokens: 50, cacheReadTokens: 800, cacheWriteTokens: 0, calls: 1 },
    ]);
    const none = sumOf();
    await new OpenAiCompatibleClient(config, { K: "k" }, reply({})).generateJson({
      ...baseReq,
      onUsage: none.onUsage,
    });
    expect(none.seen).toEqual([]);
  });
});

const U1: TokenUsage = {
  inputTokens: 10,
  outputTokens: 5,
  cacheReadTokens: 100,
  cacheWriteTokens: 20,
  calls: 2,
};

const decisionWithUsage = (): Decision =>
  ({
    schema: 1,
    repo: "acme/app",
    pr: 1,
    headSha: "h",
    baseSha: "bbbbbbbb",
    policyHash: "x",
    mode: "enforce",
    author: { login: "a", association: "MEMBER" },
    rule: { level: "L2", floor: "L0", matched: [], requireHuman: false, unmatchedFiles: 0 },
    triage: { ok: true, proposedLevel: "L2", reasons: [], usage: U1 },
    checkers: {},
    resolution: {
      finalLevel: "L2",
      applied: false,
      audit: false,
      downgrade: { stage: "shadow", effectiveStage: "shadow", reason: "not_a_downgrade" },
    },
    strategyLevel: "L2",
    steps: [
      { reviewer: "self", role: "primary", state: "completed", usage: { ...U1, calls: 7 } },
      { reviewer: "coderabbit", role: "cascade", state: "skipped" },
    ],
    gate: { conclusion: "success", enforcedConclusion: "success", reasons: [] },
    missCandidate: false,
    decidedAt: "2026-12-12T00:00:00Z",
    updatedAt: "2026-12-12T00:00:00Z",
  }) as unknown as Decision;

const rec = (over: Partial<Decision>): DecisionRecord => ({
  decision: { ...decisionWithUsage(), ...over },
  labels: [],
  source: "replay",
});

describe("usage in triage, self review, summary and report", () => {
  // Protects: triage sums the usage of its call and keeps it on the result, also when the
  // call fails after the API answered.
  it("stores usage on the triage result, on success and on failure", async () => {
    const { policy } = fixturePolicy();
    const ctx = prContext([file("Cargo.lock")]);
    const rule = evaluateRules(ctx, policy);
    const ok = new FakeLlm({
      triage: { proposed_level: "L1", reasons: [], confidence: 1, requires_maintainer: false },
    });
    ok.usage = U1;
    expect((await runTriage(ok, ctx, rule, 10_000)).usage).toEqual(U1);
    const bad = new FakeLlm({ triage: new Error("cut off") });
    bad.usage = U1;
    expect(await runTriage(bad, ctx, rule, 10_000)).toMatchObject({ ok: false, usage: U1 });
    const silent = await runTriage(
      new FakeLlm({
        triage: { proposed_level: "L1", reasons: [], confidence: 1, requires_maintainer: false },
      }),
      ctx,
      rule,
      10_000,
    );
    expect(silent).not.toHaveProperty("usage");
  });

  // Protects: the self reviewer puts the usage of its calls on the step update, which the
  // engine merges into the step (progress spreads the update), and on a failed review.
  it("stores usage on the self-review step", async () => {
    const files = [file("src/a.ts")];
    const gh = new FakeGitHub();
    gh.addPr(1, files);
    const rc: RunContext = {
      gh,
      repo: REPO,
      ctx: prContext(files, { headSha: "abcdef1234567" }),
      policy: fixturePolicy().policy,
      env: {},
      dryRun: false,
      now: () => new Date("2026-12-12T00:00:00Z"),
      debounce: async () => "ready",
      log: () => {},
    };
    const llm = new FakeLlm({
      review: { summary: "s", findings: [], verdict: "approve", verdict_reason: "" },
    });
    llm.usage = U1;
    const done = await new SelfReviewer("self", llm, 50_000).trigger(rc);
    expect(done).toMatchObject({ state: "completed", usage: U1 });
    const failing = new FakeLlm({ review: new Error("overloaded") });
    failing.usage = U1;
    expect(await new SelfReviewer("self", failing, 50_000).trigger(rc)).toMatchObject({
      state: "unavailable",
      usage: U1,
    });
  });

  // Protects: the check run shows a compact token table for triage and each reviewer with
  // usage, and the embedded decision keeps the usage (the report reads it from there).
  it("renders the token usage table and keeps usage in the embedded decision", () => {
    const text = renderSummary(decisionWithUsage());
    expect(text).toContain("<summary>Token usage</summary>");
    expect(text).toContain("| Who | Calls | Input | Cache read | Cache write | Output |");
    expect(text).toContain("| triage | 2 | 10 | 100 | 20 | 5 |");
    expect(text).toContain("| self (primary) | 7 | 10 | 100 | 20 | 5 |");
    expect(text).not.toContain("coderabbit (cascade)");
    const back = extractDecision(embedDecision(decisionWithUsage()));
    expect(back?.steps[0]?.usage?.calls).toBe(7);
    expect(back?.triage.usage).toEqual(U1);
    expect(
      renderSummary({
        ...decisionWithUsage(),
        triage: { ok: true, proposedLevel: "L2", reasons: [] },
        steps: [],
      }),
    ).not.toContain("Token usage");
  });

  // Protects: the report totals and averages tokens per reviewer, per level and for triage,
  // counting only the steps that recorded usage.
  it("aggregates token usage per reviewer, level and triage", () => {
    const records = [
      rec({}),
      rec({ pr: 2, strategyLevel: "L3" }),
      rec({
        pr: 3,
        triage: { ok: true, proposedLevel: "L2", reasons: [] },
        steps: [{ reviewer: "self", role: "primary", state: "completed" }],
      }),
    ];
    const report = buildReport(records);
    expect(report.quality.triageUsage).toMatchObject({ runs: 2, inputTokens: 20, calls: 4 });
    const self = report.quality.reviewers.find((r) => r.name === "self");
    expect(self?.usage).toMatchObject({ runs: 2, calls: 14, cacheReadTokens: 200 });
    expect(self?.usageByLevel.L2.runs).toBe(1);
    expect(self?.usageByLevel.L3.runs).toBe(1);
    const text = renderReport(report);
    expect(text).toContain("Token usage");
    expect(text).toContain("triage: 2 run(s), 4 call(s); total input 20, cache read 200");
    expect(text).toContain("per run input 10, cache read 100, cache write 20, output 5");
    expect(text).toContain("  self L3: 1 run(s)");
  });
});

describe("report usage without reviewer steps", () => {
  // Protects: triage tokens are reported even when no decision ran a reviewer (L0 or skip
  // strategies), instead of the whole usage section disappearing.
  it("renders triage usage when no step exists", () => {
    const record = {
      decision: {
        schema: 1,
        repo: "acme/app",
        pr: 1,
        headSha: "h",
        strategyLevel: "L0",
        rule: { level: "L0", floor: "L0", matched: [], requireHuman: false, unmatchedFiles: 0 },
        triage: {
          ok: true,
          proposedLevel: "L0",
          reasons: [],
          confidence: 1,
          usage: {
            inputTokens: 7,
            outputTokens: 3,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            calls: 1,
          },
        },
        steps: [],
        gate: { reasons: [] },
        missCandidate: false,
      } as unknown as Decision,
      labels: [],
      source: "replay",
    } as DecisionRecord;
    const out = renderQuality(buildQuality([record])).join("\n");
    expect(out).toContain("triage: 1 run(s)");
  });
});
