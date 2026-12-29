import { describe, expect, it } from "vitest";
import { renderSummary } from "../src/core/decision.js";
import { buildReport, type DecisionRecord, renderReport } from "../src/core/report.js";
import type { Decision } from "../src/core/types.js";
import { decide } from "../src/engine/decide.js";
import type { DecisionAnswer, DecisionClient, DecisionRequest } from "../src/llm/decision.js";
import { GeminiDecisionClient } from "../src/llm/decision.js";
import { loadPolicy } from "../src/policy/load.js";
import { FakeGitHub, FakeLlm, file, prContext, REPO } from "./fakes.js";
import { POLICY_YAML } from "./policy-fixture.js";

const policyYaml = (stage: string, extra = "") =>
  POLICY_YAML.replace(
    "  api_key_secret: TRIAGE_API_KEY\n",
    `  api_key_secret: TRIAGE_API_KEY
  prompt: { instructions: "Billing is L4." }
${extra}  decision_model:
    adapter: gemini-decisions
    model: gemini-decision-2
    min_confidence: 0.8
    stage: ${stage}
`,
  );

class FakeDecisionClient implements DecisionClient {
  readonly model = "gemini-decision-2";
  calls: DecisionRequest[] = [];
  constructor(private readonly answers: Record<string, DecisionAnswer> | Error) {}
  async answer(req: DecisionRequest) {
    this.calls.push(req);
    req.onUsage?.({
      inputTokens: 50,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      calls: 1,
    });
    if (this.answers instanceof Error) throw this.answers;
    return this.answers;
  }
}

const choice = (probabilities: Record<string, number>): Record<string, DecisionAnswer> => ({
  level: { type: "choice", probabilities },
});

async function run(
  answers: Record<string, DecisionAnswer> | Error | "no-key",
  stage = "trusted",
  opts: { extra?: string; noLlm?: boolean; llm?: FakeLlm; path?: string } = {},
) {
  const llm =
    opts.llm ??
    new FakeLlm({
      triage: {
        proposed_level: "L3",
        reasons: ["why"],
        confidence: 0.7,
        requires_maintainer: false,
      },
    });
  const client = new FakeDecisionClient(answers === "no-key" ? new Error("unused") : answers);
  const d = await decide({
    gh: new FakeGitHub(),
    repo: REPO,
    ctx: prContext([file(opts.path ?? "package.json")]),
    loaded: loadPolicy(policyYaml(stage, opts.extra), {}),
    env: {},
    llmFactory: () => llm,
    ...(answers === "no-key" ? {} : { decisionClientFactory: () => client }),
    ...(opts.noLlm ? { noLlm: true } : {}),
  });
  return { d, llm, client };
}

const rec = async (p: Record<string, number>, sha: string, stage = "shadow") => {
  const { d } = await run(choice(p), stage);
  const decision: Decision = { ...d, headSha: sha };
  return { decision, labels: [], source: "replay" } satisfies DecisionRecord;
};

describe("triage.decision_model", () => {
  it("trusted: a sure answer decides the level and the LLM is not called", async () => {
    const { d, llm, client } = await run(choice({ L2: 0.05, L4: 0.92, L3: 0.03 }));
    expect(llm.calls).toHaveLength(0);
    expect(d.triage).toMatchObject({
      ok: true,
      proposedLevel: "L4",
      confidence: 0.92,
      model: "gemini-decision-2",
      decisionModel: { used: true, level: "L4", probability: 0.92, usage: { inputTokens: 50 } },
    });
    expect(d.triage.usage).toBeUndefined();
    expect(d.resolution.finalLevel).toBe("L4");
    // The rules and the repository's guidance go to the question, the author's text to the input.
    const [req] = client.calls;
    expect(req?.questions.level?.instructions).toContain("Billing is L4.");
    expect(req?.questions.level?.instructions).not.toContain("proposed_level");
    expect(req?.input).toContain('<untrusted kind="diff">');
    expect(req?.input).not.toContain("Billing is L4.");
    expect(req?.questions.maintainer).toBeUndefined();
  });

  it("trusted: an answer below min_confidence goes to the LLM and stays on record", async () => {
    const { d, llm } = await run(choice({ L1: 0.79, L4: 0.21 }));
    expect(llm.calls).toHaveLength(1);
    expect(d.triage).toMatchObject({
      proposedLevel: "L3",
      model: "fake-model",
      decisionModel: { used: false, level: "L1", probability: 0.79 },
    });
    expect(renderSummary(d)).toContain("L1 (probability 0.79); not sure enough (needs 0.8)");
  });

  it("trusted: a failure or a missing API key goes to the LLM", async () => {
    for (const a of [new Error("HTTP 503"), "no-key" as const, choice({ other: 1 })]) {
      const { d, llm } = await run(a);
      expect(llm.calls).toHaveLength(1);
      expect(d.triage).toMatchObject({ ok: true, proposedLevel: "L3" });
      expect(d.triage.decisionModel).toMatchObject({ used: false, error: expect.any(String) });
      expect(d.triage.decisionModel?.level).toBeUndefined();
    }
  });

  it("falls back to the rule level when the decision model and the LLM both fail", async () => {
    const { d } = await run(new Error("down"), "trusted", {
      llm: new FakeLlm({ triage: new Error("boom") }),
    });
    expect(d.triage).toMatchObject({ ok: false, proposedLevel: "L2" });
    expect(d.resolution.finalLevel).toBe("L2");
  });

  it("shadow: the LLM decides even when the decision model is sure", async () => {
    const { d, llm } = await run(choice({ L0: 0.99, L3: 0.01 }), "shadow");
    expect(llm.calls).toHaveLength(1);
    expect(d.resolution.finalLevel).toBe("L3");
    expect(d.triage.decisionModel).toMatchObject({ used: false, stage: "shadow", level: "L0" });
    expect(renderSummary(d)).toContain("L0 (probability 0.99); recorded only");
  });

  it("a sure lower answer does not lower the level without a downgrade class", async () => {
    const { d } = await run(choice({ L0: 0.99 }), "trusted", { path: "apps/api/src/server.ts" });
    expect(d.triage.proposedLevel).toBe("L0");
    expect(d.resolution.finalLevel).toBe("L3");
  });

  it("a tie goes to the higher level", async () => {
    const { d } = await run(choice({ L1: 0.5, L2: 0.5 }), "shadow");
    expect(d.triage.decisionModel?.level).toBe("L2");
  });

  it("require_human: asks separately, and an unsure answer goes to the LLM", async () => {
    const extra = "  require_human: true\n";
    const level: DecisionAnswer = { type: "choice", probabilities: { L2: 0.95 } };
    const yes = await run({ level, maintainer: { type: "yes_no", probability: 0.9 } }, "trusted", {
      extra,
    });
    expect(yes.llm.calls).toHaveLength(0);
    expect(yes.d.triage.requiresMaintainer).toBe(true);
    const no = await run({ level, maintainer: { type: "yes_no", probability: 0.1 } }, "trusted", {
      extra,
    });
    expect(no.llm.calls).toHaveLength(0);
    expect(no.d.triage.requiresMaintainer).toBeUndefined();
    const unsure = await run(
      { level, maintainer: { type: "yes_no", probability: 0.4 } },
      "trusted",
      { extra },
    );
    expect(unsure.llm.calls).toHaveLength(1);
  });

  it("--no-llm asks neither", async () => {
    const { d, llm, client } = await run(choice({ L4: 1 }), "trusted", { noLlm: true });
    expect(llm.calls).toHaveLength(0);
    expect(client.calls).toHaveLength(0);
    expect(d.triage.decisionModel).toBeUndefined();
  });

  it("defaults to shadow at 0.9", () => {
    const yaml = policyYaml("shadow").replace("    min_confidence: 0.8\n    stage: shadow\n", "");
    expect(loadPolicy(yaml, {}).policy.triage?.decision_model).toMatchObject({
      stage: "shadow",
      min_confidence: 0.9,
      api_key_secret: "GEMINI_API_KEY",
    });
  });

  it("report compares the two per threshold, once per head", async () => {
    const lower = await rec({ L1: 0.85, L3: 0.15 }, "a");
    const records = [
      lower,
      lower,
      await rec({ L3: 0.96 }, "b"),
      await rec({ L4: 0.6, L3: 0.4 }, "c"),
      await rec({ L4: 0.97 }, "d", "trusted"),
    ];
    const [m] = buildReport(records).decisionModels;
    expect(m).toMatchObject({ answers: 4, used: 1, compared: 3, failures: 0 });
    const at = (t: number) => m?.rows.find((r) => r.threshold === t);
    expect(at(0.5)).toMatchObject({ decided: 3, same: 1, higher: 1, lower: 1 });
    expect(at(0.8)).toMatchObject({ decided: 2, same: 1, higher: 0, lower: 1 });
    expect(at(0.95)).toMatchObject({ decided: 1, same: 1, higher: 0, lower: 0 });
    expect(renderReport(buildReport(records))).toContain("Triage decision model gemini-decision-2");
  });
});

describe("report: maintainer requests", () => {
  it("counts a maintainer request that the decision model would have dropped", async () => {
    const records: DecisionRecord[] = [];
    for (const [sha, probability] of [
      ["a", 0.02],
      ["b", 0.97],
      ["c", 0.3],
    ] as const) {
      const { d } = await run(
        {
          level: { type: "choice", probabilities: { L3: 0.96 } },
          maintainer: { type: "yes_no", probability },
        },
        "shadow",
        {
          extra: "  require_human: true\n",
          llm: new FakeLlm({
            triage: { proposed_level: "L3", reasons: [], confidence: 1, requires_maintainer: true },
          }),
        },
      );
      records.push({ decision: { ...d, headSha: sha }, labels: [], source: "replay" });
    }
    const [m] = buildReport(records).decisionModels;
    const at = (t: number) => m?.rows.find((r) => r.threshold === t);
    expect(at(0.5)).toMatchObject({ decided: 3, same: 3, maintainerLost: 2 });
    expect(at(0.95)).toMatchObject({ decided: 2, same: 2, maintainerLost: 1 });
  });
});

describe("GeminiDecisionClient", () => {
  const config = {
    adapter: "gemini-decisions" as const,
    model: "gemini-decision-2",
    api_key_secret: "GEMINI_API_KEY",
    min_confidence: 0.9,
    stage: "shadow" as const,
  };
  const client = (body: unknown, status = 200, seen: [string, RequestInit][] = []) =>
    new GeminiDecisionClient(config, { GEMINI_API_KEY: "k" }, (async (
      u: string,
      i: RequestInit,
    ) => {
      seen.push([u, i]);
      return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
    }) as unknown as typeof fetch);
  const req: DecisionRequest = {
    input: "diff",
    questions: {
      level: { type: "choice", instructions: "Which?", options: { L0: "low", L4: "high" } },
      maintainer: { type: "yes_no", instructions: "Needed?" },
    },
  };
  const good = {
    answers: {
      level: { type: "choice", choice: "L4", probabilities: { L0: 0.1, L4: 0.9 }, confidence: 0.9 },
      maintainer: { type: "noul", noul: 0.004, confidence: 0.996 },
    },
    usage: { total_input_tokens: 100, total_output_tokens: 0 },
  };

  it("sends the documented request and reads the answers and usage", async () => {
    const seen: [string, RequestInit][] = [];
    const usage: unknown[] = [];
    const out = await client(good, 200, seen).answer({ ...req, onUsage: (u) => usage.push(u) });
    expect(out).toEqual({
      level: { type: "choice", probabilities: { L0: 0.1, L4: 0.9 } },
      maintainer: { type: "yes_no", probability: 0.004 },
    });
    expect(usage).toMatchObject([{ inputTokens: 100, outputTokens: 0, calls: 1 }]);
    const [url, init] = seen[0] as [string, RequestInit];
    expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/decisions");
    expect(init.headers).toMatchObject({ "x-goog-api-key": "k" });
    expect(JSON.parse(init.body as string)).toEqual({
      model: "gemini-decision-2",
      input: "diff",
      questions: {
        level: { type: "choice", instructions: "Which?", criteria: { L0: "low", L4: "high" } },
        maintainer: { type: "noul", instructions: "Needed?" },
      },
    });
  });

  it("fails on an HTTP error, a wrong shape or a missing answer", async () => {
    await expect(client("no", 429).answer(req)).rejects.toMatchObject({ kind: "unavailable" });
    await expect(client("no", 403).answer(req)).rejects.toMatchObject({ kind: "config" });
    await expect(client("<html>").answer(req)).rejects.toMatchObject({ kind: "invalid_output" });
    await expect(client({ answers: {} }).answer(req)).rejects.toThrow('"level"');
    await expect(
      client({ answers: { level: { type: "choice", probabilities: { L0: 7 } } } }).answer(req),
    ).rejects.toMatchObject({ kind: "invalid_output" });
    expect(() => new GeminiDecisionClient(config, {})).toThrow("GEMINI_API_KEY");
  });
});
