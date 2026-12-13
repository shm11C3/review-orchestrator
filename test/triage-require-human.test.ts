import { describe, expect, it } from "vitest";
import { renderSummary } from "../src/core/decision.js";
import { maintainerRequirement } from "../src/core/maintainer.js";
import { handlePullRequest } from "../src/engine/handle.js";
import { botApprovalExclusion } from "../src/engine/publish.js";
import { loadPolicy, PolicyError } from "../src/policy/load.js";
import { buildTriageSystemPrompt, runTriage } from "../src/triage/index.js";
import { FakeGitHub, FakeLlm, file, prContext, REPO } from "./fakes.js";
import { POLICY_YAML } from "./policy-fixture.js";
import { evaluateRules } from "../src/core/rules.js";

const withFlag = (yaml: string, on = true) =>
  yaml.replace(
    "  api_key_secret: TRIAGE_API_KEY\n",
    `  api_key_secret: TRIAGE_API_KEY\n  require_human: ${on}\n`,
  );

// A policy whose only maintainer requirement could come from triage.
const NO_HUMAN_YAML = `
version: 1
default_level: L2
strategies:
  L0: { type: skip }
  L1: { type: skip }
  L2: { type: skip }
  L3: { type: skip }
  L4: { type: skip }
triage:
  adapter: openai-compatible
  base_url: https://llm.example.test/v1
  model: tiny
  api_key_secret: TRIAGE_API_KEY
  require_human: true
`;

const out = (requires_maintainer: boolean) =>
  new FakeLlm({
    triage: { proposed_level: "L2", reasons: ["ffi"], confidence: 0.8, requires_maintainer },
  });

function run(yaml: string, triage: unknown) {
  const gh = new FakeGitHub();
  gh.files.set("base:.review-policy.yaml", yaml);
  gh.addPr(1, [file("src/lib/x.ts")]);
  const llm = new FakeLlm({ triage });
  return handlePullRequest({
    gh,
    repo: REPO,
    number: 1,
    env: {},
    dryRun: true,
    llmFactory: () => llm,
    adapters: new Map(),
  });
}

describe("triage.require_human in the policy", () => {
  // Protects: the key loads, and defaults to off so existing policies do not change.
  it("accepts the key and defaults to false", () => {
    const on = loadPolicy(withFlag(POLICY_YAML), {}).policy;
    expect(on.triage?.require_human).toBe(true);
    expect(loadPolicy(POLICY_YAML, {}).policy.triage?.require_human).toBe(false);
  });

  // Protects: a policy that lets triage ask for a maintainer must have someone to ask.
  it("rejects the key when no reviewer with adapter: human exists", () => {
    expect(() => loadPolicy(NO_HUMAN_YAML, {})).toThrow(PolicyError);
    expect(() => loadPolicy(NO_HUMAN_YAML, {})).toThrow(/no reviewer with adapter: human/);
    const withHuman = `${NO_HUMAN_YAML}reviewers:\n  boss:\n    adapter: human\n    maintainers: ["@boss"]\n`;
    expect(() => loadPolicy(withHuman, {})).not.toThrow();
  });
});

describe("buildTriageSystemPrompt requires_maintainer", () => {
  // Protects: the model is only invited to ask for a maintainer when the policy allows it.
  it("adds the maintainer paragraph only when requireHuman is on", () => {
    const on = buildTriageSystemPrompt({ requireHuman: true });
    expect(on).toContain("Also set requires_maintainer to true");
    expect(on).toContain("The flag can only add a maintainer");
    expect(on).not.toContain("Always return requires_maintainer as false.");
    const off = buildTriageSystemPrompt();
    expect(off).toContain("Always return requires_maintainer as false.");
    expect(off).not.toContain("Also set requires_maintainer to true");
    expect(off).toContain("requires_maintainer (true or false)");
  });

  // Protects: the fixed opening works for risk-based and design-based level meanings.
  it("does not call the levels risk levels", () => {
    const p = buildTriageSystemPrompt();
    expect(p).toContain("You decide how much review a pull request needs");
    expect(p).toContain("Levels:\n");
    expect(p).not.toMatch(/riskier|safer|Risk levels/);
  });
});

describe("runTriage requires_maintainer", () => {
  const ctx = prContext([file("src/lib/x.ts")]);
  const rule = evaluateRules(ctx, loadPolicy(POLICY_YAML, {}).policy);
  // Protects: only a true answer is recorded, and a failure never sets it.
  it("records true, omits false, and never sets it on failure", async () => {
    expect((await runTriage(out(true), ctx, rule, 1000)).requiresMaintainer).toBe(true);
    expect(await runTriage(out(false), ctx, rule, 1000)).not.toHaveProperty("requiresMaintainer");
    const failed = await runTriage(new FakeLlm({ triage: new Error("boom") }), ctx, rule, 1000);
    expect(failed).toMatchObject({ ok: false });
    expect(failed).not.toHaveProperty("requiresMaintainer");
  });
});

describe("maintainerRequirement", () => {
  const policyOn = loadPolicy(withFlag(POLICY_YAML), {}).policy;
  const policyOff = loadPolicy(POLICY_YAML, {}).policy;
  const l2 = policyOn.strategies.L2 as never;
  const l4 = policyOn.strategies.L4 as never;
  const asks = { ok: true, requiresMaintainer: true };

  // Protects: triage adds a maintainer only with the policy flag on and a successful triage.
  it("requires a maintainer from triage only when the flag is on and triage succeeded", () => {
    const rule = { requireHuman: false };
    expect(maintainerRequirement(policyOn, rule, l2, asks)).toEqual({
      required: true,
      byTriage: true,
    });
    expect(maintainerRequirement(policyOff, rule, l2, asks).required).toBe(false);
    expect(
      maintainerRequirement(policyOn, rule, l2, { ok: false, requiresMaintainer: true }).required,
    ).toBe(false);
    expect(maintainerRequirement(policyOn, rule, l2, { ok: true }).required).toBe(false);
  });

  // Protects: triage never removes a requirement that a rule or strategy sets.
  it("keeps a rule's or strategy's requirement whatever triage says", () => {
    const no = { ok: true, requiresMaintainer: false };
    expect(maintainerRequirement(policyOn, { requireHuman: true }, l2, no)).toEqual({
      required: true,
      byTriage: false,
    });
    expect(maintainerRequirement(policyOff, { requireHuman: false }, l4, no).required).toBe(true);
    expect(maintainerRequirement(policyOn, { requireHuman: true }, l2, asks).byTriage).toBe(false);
  });
});

describe("the gate with a triage maintainer request", () => {
  const asks = {
    proposed_level: "L2",
    reasons: ["new unsafe FFI"],
    confidence: 0.9,
    requires_maintainer: true,
  };

  // Protects: a design-light but sensitive change reaches a maintainer through triage.
  it("holds the gate for a maintainer and says triage asked", async () => {
    const r = await run(withFlag(POLICY_YAML), asks);
    expect(r.decision.triage.requiresMaintainer).toBe(true);
    expect(r.decision.gate).toMatchObject({ humanRequired: true, humanApproved: false });
    expect(r.decision.gate.reasons).toContain("maintainer required by triage");
    const summary = renderSummary(r.decision);
    expect(summary).toContain("Maintainer required by triage.");
    expect(summary).toContain("| Maintainer approval | required |");
  });

  // Protects: with the flag off, the model's answer is ignored and dropped from the record.
  it("ignores the request when triage.require_human is off", async () => {
    const r = await run(POLICY_YAML, asks);
    expect(r.decision.gate.humanRequired).toBe(false);
    expect(r.decision.triage).not.toHaveProperty("requiresMaintainer");
  });

  // Protects: a failed triage falls back to the rules and adds no maintainer.
  it("adds no maintainer when triage fails", async () => {
    const r = await run(withFlag(POLICY_YAML), new Error("down"));
    expect(r.decision.triage.ok).toBe(false);
    expect(r.decision.gate.humanRequired).toBe(false);
  });

  // Protects: triage saying false never lifts a rule's maintainer requirement.
  it("keeps a rule's requirement when triage does not ask", async () => {
    const gh = new FakeGitHub();
    gh.files.set("base:.review-policy.yaml", withFlag(POLICY_YAML));
    gh.addPr(2, [file(".github/workflows/ci.yml")]);
    const llm = new FakeLlm({ triage: { ...asks, requires_maintainer: false } });
    const r = await handlePullRequest({
      gh,
      repo: REPO,
      number: 2,
      env: {},
      dryRun: true,
      llmFactory: () => llm,
      adapters: new Map(),
    });
    expect(r.decision.gate.humanRequired).toBe(true);
    expect(r.decision.gate.reasons).not.toContain("maintainer required by triage");
  });

  // Protects: the bot does not stand in for the maintainer triage asked for.
  it("does not let the bot approve a change triage sent to a maintainer", async () => {
    const r = await run(withFlag(POLICY_YAML), asks);
    const { policy } = loadPolicy(withFlag(POLICY_YAML), {});
    expect(botApprovalExclusion(r.decision, policy)).toBe("needs a maintainer");
  });
});
