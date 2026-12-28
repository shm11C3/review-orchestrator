import { describe, expect, it } from "vitest";
import { CodeRabbitReviewer } from "../src/adapters/coderabbit.js";
import { SelfReviewer } from "../src/adapters/self.js";
import type { ReviewerAdapter } from "../src/adapters/types.js";
import { renderSummary } from "../src/core/decision.js";
import type { DecisionRecord } from "../src/core/report.js";
import { buildQuality } from "../src/core/reviewer-quality.js";
import {
  advance,
  evaluateGate,
  isMissCandidate,
  planSteps,
  sampleFor,
  strategyFor,
} from "../src/core/strategy.js";
import type { ReviewStep } from "../src/core/types.js";
import { handlePullRequest } from "../src/engine/handle.js";
import { loadPolicy, PolicyError } from "../src/policy/load.js";
import { FakeGitHub, FakeLlm, file, REPO } from "./fakes.js";
import { POLICY_YAML } from "./policy-fixture.js";

const L3_LINE = "L3: { type: review, reviewers: [coderabbit], fallback: self }";
const withL3 = (line: string) => POLICY_YAML.replace(L3_LINE, line);
const KEY = { repo: "acme/app", pr: 7 };

const CASCADE = (rate: number, extra = "") =>
  withL3(
    `L3: { type: cascade, reviewers: [self, coderabbit], escalate_on: { min_severity: high }, fallback: coderabbit, sample: { reviewers: [coderabbit], rate: ${rate} }${extra} }`,
  );
const SAMPLE_SELF = (rate: number) =>
  withL3(
    `L3: { type: review, reviewers: [coderabbit], sample: { reviewers: [self], rate: ${rate} }, block_on: { min_severity: high } }`,
  );

const badSample = (reviewers: string) =>
  withL3(`L3: { type: review, reviewers: [self], sample: { reviewers: ${reviewers}, rate: 0.5 } }`);
const rateSample = (r: number) =>
  withL3(
    `L3: { type: review, reviewers: [self], sample: { reviewers: [coderabbit], rate: ${r} } }`,
  );
const completed = (s: ReviewStep, extra: Partial<ReviewStep> = {}): ReviewStep => ({
  ...s,
  state: "completed",
  ...extra,
});
const twoSteps = (primary: Partial<ReviewStep>, sample: Partial<ReviewStep>): ReviewStep[] => [
  { reviewer: "self", role: "primary", state: "completed", ...primary },
  { reviewer: "coderabbit", role: "sample", state: "completed", ...sample },
];
const coderabbitWith = (max: number) =>
  new CodeRabbitReviewer("coderabbit", {
    adapter: "coderabbit",
    trigger: "comment",
    label: "coderabbit-review",
    bot_login: "coderabbitai[bot]",
    budget: { max_per_head: max, debounce_seconds: 0 },
  });

const policyOf = (yaml: string) => loadPolicy(yaml, {}).policy;

describe("policy schema: sample", () => {
  // Protects: `sample` is accepted on review and cascade strategies.
  it("accepts sample on review and cascade", () => {
    expect(strategyFor(policyOf(CASCADE(0.3)), "L3")).toMatchObject({
      sample: { reviewers: ["coderabbit"], rate: 0.3 },
    });
    expect(strategyFor(policyOf(SAMPLE_SELF(1)), "L3")).toMatchObject({
      sample: { reviewers: ["self"], rate: 1 },
    });
  });

  // Protects: a skip strategy has nothing to sample; the key is rejected like any unknown key.
  it("rejects sample on skip", () => {
    const yaml = POLICY_YAML.replace(
      "L0: { type: skip }",
      "L0: { type: skip, sample: { reviewers: [self], rate: 0.5 } }",
    );
    expect(() => loadPolicy(yaml, {})).toThrow(PolicyError);
  });

  // Protects: sample reviewers are validated like other reviewer references, and a human cannot sample.
  it("rejects unknown and human reviewers, and an empty list", () => {
    expect(() => loadPolicy(badSample("[nobody]"), {})).toThrow(/unknown reviewer "nobody"/);
    expect(() => loadPolicy(badSample("[humans]"), {})).toThrow(/human reviewer/);
    expect(() => loadPolicy(badSample("[]"), {})).toThrow(PolicyError);
  });

  // Protects: a rate outside [0, 1] is rejected; the ends are allowed.
  it("rejects a rate outside [0, 1]", () => {
    expect(() => loadPolicy(rateSample(1.1), {})).toThrow(PolicyError);
    expect(() => loadPolicy(rateSample(-0.1), {})).toThrow(PolicyError);
    expect(() => loadPolicy(rateSample(0), {})).not.toThrow();
    expect(() => loadPolicy(rateSample(1), {})).not.toThrow();
  });
});

describe("sampling choice", () => {
  // Protects: rate 0 never samples and rate 1 always does, whatever the pull request.
  it("never samples at rate 0 and always at rate 1", () => {
    for (let pr = 1; pr <= 50; pr++) {
      expect(sampleFor(policyOf(CASCADE(0)), "L3", { repo: "acme/app", pr })).toBeNull();
      expect(sampleFor(policyOf(CASCADE(1)), "L3", { repo: "acme/app", pr })).not.toBeNull();
    }
  });

  // Protects: the choice is per pull request (repo, number, level), so a new head commit does not change it.
  it("gives the same answer every time for one pull request, and about the rate overall", () => {
    const p = policyOf(CASCADE(0.3));
    const chosen = (pr: number) => sampleFor(p, "L3", { repo: "acme/app", pr }) !== null;
    let n = 0;
    for (let pr = 1; pr <= 400; pr++) {
      expect(chosen(pr)).toBe(chosen(pr));
      if (chosen(pr)) n++;
    }
    expect(n).toBeGreaterThan(80);
    expect(n).toBeLessThan(160);
  });

  // Protects: no sample step for a pull request that was not picked, and no sample on a strategy without one.
  it("plans no sample step when not picked or not configured", () => {
    expect(planSteps(policyOf(CASCADE(0)), "L3", null, KEY).map((s) => s.role)).toEqual([
      "primary",
      "cascade",
      "fallback",
    ]);
    expect(planSteps(policyOf(POLICY_YAML), "L3", null, KEY).map((s) => s.role)).toEqual([
      "primary",
      "fallback",
    ]);
  });

  // Protects: a sample reviewer that is already a primary reviewer is not reviewing twice.
  it("adds no sample step for a primary reviewer", () => {
    const yaml = withL3(
      "L3: { type: review, reviewers: [coderabbit], sample: { reviewers: [coderabbit, self], rate: 1 } }",
    );
    expect(
      planSteps(policyOf(yaml), "L3", null, KEY).map((s) => `${s.reviewer}:${s.role}`),
    ).toEqual(["coderabbit:primary", "self:sample"]);
  });
});

describe("sample steps in the plan and the gate", () => {
  const policy = policyOf(CASCADE(1));
  const strategy = strategyFor(policy, "L3");
  const gate = (steps: ReviewStep[]) =>
    evaluateGate({
      level: "L3",
      strategy,
      steps,
      humanRequired: false,
      humanApproved: false,
      mode: "enforce",
    });

  // Protects: a sample step is triggered immediately, like a primary, and the gate waits for it.
  it("triggers the sample step at once and holds the gate while it is open", () => {
    const steps = planSteps(policy, "L3", null, KEY);
    expect(steps.map((s) => s.role)).toEqual(["primary", "cascade", "fallback", "sample"]);
    expect(advance(steps, strategy).toTrigger).toEqual([0, 3]);

    const first = steps.map((s) => (s.role === "primary" ? completed(s, { findingsCount: 0 }) : s));
    const g = gate(
      advance(first, strategy).steps.map((s) =>
        s.role === "cascade" || s.role === "fallback" ? { ...s, state: "skipped" as const } : s,
      ),
    );
    expect(g.enforcedConclusion).toBe("pending");
    expect(g.reasons.join(" ")).toContain("waiting for the sampled reviewer coderabbit");
  });

  // Protects: an optional sample that ends unavailable or failed never blocks and never asks for a maintainer.
  it.each(["unavailable", "failed"] as const)("ignores a sample step that is %s", (state) => {
    const steps = planSteps(policy, "L3", null, KEY).map((s) => {
      if (s.role === "primary") return completed(s, { findingsCount: 0 });
      if (s.role === "sample") return { ...s, state };
      return { ...s, state: "skipped" as const };
    });
    const g = gate(steps);
    expect(g).toMatchObject({ enforcedConclusion: "success", humanRequired: false });
  });

  // Protects: a coderabbit cascade/fallback step is not started when coderabbit is also sampled; it follows the sample step.
  it("does not trigger a cascade or fallback step of a sampled reviewer", () => {
    const steps = planSteps(policy, "L3", null, KEY).map((s) =>
      s.role === "primary" ? completed(s, { findingsCount: 1, maxSeverity: "high" as const }) : s,
    );
    const first = advance(steps, strategy);
    // The sample is still planned: the cascade step waits instead of being triggered.
    expect(first.toTrigger).toEqual([3]);
    expect(first.steps[1]?.state).toBe("planned");

    const running = first.steps.map((s) =>
      s.role === "sample" ? { ...s, state: "triggered" as const, triggeredAt: "t" } : s,
    );
    const second = advance(running, strategy);
    expect(second.toTrigger).toEqual([]);
    expect(second.steps[1]).toMatchObject({
      state: "triggered",
      viaSample: true,
      triggeredAt: "t",
    });
  });
});

describe("review-miss candidate from the sample", () => {
  // Protects: a high finding from the sample that the first reviewer did not make is a miss candidate.
  it("flags a high sample finding the primary did not report", () => {
    expect(
      isMissCandidate(
        "not_a_downgrade",
        false,
        twoSteps({ findingsCount: 0 }, { maxSeverity: "high" }),
      ),
    ).toBe(true);
  });

  // Protects: no candidate when the primary found the same class of problem, the sample found less, or the primary never reviewed.
  it("does not flag when the primary also found it, the sample found less, or nobody reviewed first", () => {
    const h = "high" as const;
    expect(
      isMissCandidate("not_a_downgrade", false, twoSteps({ maxSeverity: h }, { maxSeverity: h })),
    ).toBe(false);
    expect(isMissCandidate("not_a_downgrade", false, twoSteps({}, { maxSeverity: "low" }))).toBe(
      false,
    );
    expect(
      isMissCandidate(
        "not_a_downgrade",
        false,
        twoSteps({ state: "unavailable" }, { maxSeverity: h }),
      ),
    ).toBe(false);
    expect(
      isMissCandidate(
        "not_a_downgrade",
        false,
        twoSteps({ state: "triggered" }, { maxSeverity: h }),
      ),
    ).toBe(false);
  });
});

const NOW = () => new Date("2026-12-14T00:00:00Z");

function setup(yaml: string, severity = "low") {
  const gh = new FakeGitHub();
  gh.files.set("base:.review-policy.yaml", yaml);
  const triage = new FakeLlm({
    triage: { proposed_level: "L3", reasons: ["api"], confidence: 0.9, requires_maintainer: false },
  });
  const review = new FakeLlm({
    review: {
      summary: "ok",
      verdict: "approve",
      verdict_reason: "fine",
      findings: [
        {
          path: "apps/api/src/server.ts",
          line: 3,
          severity,
          title: "t",
          body: "",
          evidence: "-a\n+b",
        },
      ],
    },
  });
  const adapters = new Map<string, ReviewerAdapter>([
    ["self", new SelfReviewer("self", review, 50_000)],
    ["coderabbit", coderabbitWith(3)],
  ]);
  const run = (n: number) =>
    handlePullRequest({
      gh,
      repo: REPO,
      number: n,
      env: {},
      llmFactory: () => triage,
      adapters,
      now: NOW,
      sleep: async () => {},
    });
  const triggers = (n: number) =>
    gh.prs.get(n)?.comments.filter((c) => c.body.startsWith("@coderabbitai review")).length;
  return { gh, run, triggers };
}

const crReview = (n: number, state = "COMMENTED") => ({
  id: 900 + n,
  userLogin: "coderabbitai[bot]",
  state,
  commitId: `head${n}`,
  submittedAt: "2026-12-14T00:05:00Z",
});

describe("a sampled pull request (engine)", () => {
  // Protects: a sampled PR triggers the sample reviewer at once, the gate waits for it, and the check run says why.
  it("starts the sample reviewer, waits for it, and shows it in the check run", async () => {
    const { gh, run, triggers } = setup(CASCADE(1));
    const pr = gh.addPr(7, [file("apps/api/src/server.ts")]);
    const first = await run(7);
    expect(first.decision.sampled).toEqual({ reviewers: ["coderabbit"], rate: 1 });
    expect(first.decision.steps.map((s) => `${s.reviewer}:${s.role}:${s.state}`)).toEqual([
      "self:primary:completed",
      "coderabbit:cascade:skipped",
      "coderabbit:fallback:skipped",
      "coderabbit:sample:triggered",
    ]);
    expect(triggers(7)).toBe(1);
    // The pull request itself says why CodeRabbit was asked, not only the check run.
    expect(pr.comments.map((c) => c.body).join("\n")).toContain(
      "Why: picked for a sampled second review (100% of L3 pull requests)",
    );
    expect(first.decision.gate.enforcedConclusion).toBe("pending");
    expect(first.decision.gate.reasons.join(" ")).toContain(
      "waiting for the sampled reviewer coderabbit",
    );
    const text = renderSummary(first.decision);
    expect(text).toContain("| coderabbit | sample |");
    expect(text).toContain("Sampled for a second review by coderabbit (100% of L3 pull requests).");

    pr.reviews.push(crReview(7));
    pr.reviewComments[907] = 2;
    const second = await run(7);
    expect(second.decision.gate.enforcedConclusion).toBe("success");
    expect(triggers(7)).toBe(1);
  });

  // Protects: an unsampled PR plans and runs exactly as before the feature.
  it("behaves as before when the pull request is not sampled", async () => {
    const { gh, run, triggers } = setup(CASCADE(0));
    gh.addPr(7, [file("apps/api/src/server.ts")]);
    const r = await run(7);
    expect(r.decision.sampled).toBeUndefined();
    expect(r.decision.steps.map((s) => s.role)).toEqual(["primary", "cascade", "fallback"]);
    expect(triggers(7)).toBe(0);
    expect(r.decision.gate.enforcedConclusion).toBe("success");
    expect(renderSummary(r.decision)).not.toContain("Sampled for a second review");
  });

  // Protects: a sample reviewer that is rate limited does not block the gate or call for a maintainer.
  it("does not block when the sample reviewer is unavailable", async () => {
    const { gh, run } = setup(CASCADE(1));
    const pr = gh.addPr(7, [file("apps/api/src/server.ts")]);
    await run(7);
    pr.comments.push({
      userLogin: "coderabbitai[bot]",
      body: "<!-- rate limited by coderabbit.ai -->\nPlease wait.",
      createdAt: "2026-12-14T00:01:00Z",
    });
    const r = await run(7);
    expect(r.decision.steps.find((s) => s.role === "sample")?.state).toBe("unavailable");
    expect(r.decision.gate).toMatchObject({ enforcedConclusion: "success", humanRequired: false });
  });

  // Protects: CodeRabbit is requested once per head when it is both the escalation target and the sample.
  it("triggers CodeRabbit once when it is the cascade, the fallback and the sample", async () => {
    const { gh, run, triggers } = setup(CASCADE(1), "high");
    const pr = gh.addPr(7, [file("apps/api/src/server.ts")]);
    const first = await run(7);
    // The high finding escalates to coderabbit; the sample step is the one that runs it.
    expect(first.decision.steps.find((s) => s.role === "cascade")).toMatchObject({
      state: "triggered",
      viaSample: true,
    });
    expect(triggers(7)).toBe(1);

    pr.reviews.push(crReview(7));
    pr.reviewComments[907] = 1;
    const second = await run(7);
    expect(triggers(7)).toBe(1);
    expect(
      second.decision.steps.filter((s) => s.reviewer === "coderabbit" && s.state === "completed")
        .length,
    ).toBeGreaterThan(0);
    expect(second.decision.gate.enforcedConclusion).toBe("success");
  });

  // Protects: a completed sample with a high finding holds the gate (block_on) and is a miss candidate when the primary found nothing high.
  it("holds the gate on a high sample finding and flags a miss candidate", async () => {
    const { gh, run } = setup(SAMPLE_SELF(1), "high");
    const pr = gh.addPr(7, [file("apps/api/src/server.ts")]);
    const first = await run(7);
    expect(first.decision.missCandidate).toBe(false);
    pr.reviews.push(crReview(7));
    pr.reviewComments[907] = 0;
    const r = await run(7);
    expect(r.decision.steps.find((s) => s.role === "sample")).toMatchObject({
      reviewer: "self",
      state: "completed",
      maxSeverity: "high",
    });
    expect(r.decision.gate.enforcedConclusion).toBe("action_required");
    expect(r.decision.gate.reasons.join(" ")).toContain(
      "self reported a high finding (block_on high)",
    );
    expect(r.decision.missCandidate).toBe(true);
  });
});

describe("reviewer agreement with a sample step", () => {
  // Protects: the agreement report compares a primary reviewer with its sample reviewer on the same head.
  it("counts a primary and sample pair", () => {
    const record = {
      decision: {
        schema: 1,
        repo: "acme/app",
        pr: 7,
        headSha: "h",
        baseSha: "b",
        policyHash: "x",
        mode: "enforce",
        rule: { level: "L3", floor: "L0", matched: [], requireHuman: false, unmatchedFiles: 0 },
        strategyLevel: "L3",
        steps: [
          { reviewer: "self", role: "primary", state: "completed", findingsCount: 0 },
          {
            reviewer: "coderabbit",
            role: "sample",
            state: "completed",
            findingsCount: 2,
            maxSeverity: "high",
          },
        ],
        triage: { ok: true, proposedLevel: "L2", reasons: [] },
        gate: { reasons: [] },
        missCandidate: false,
        updatedAt: "2026-12-14T00:00:00Z",
      } as unknown as DecisionRecord["decision"],
      labels: [],
      source: "replay",
    } as DecisionRecord;
    const q = buildQuality([record]);
    expect(q.pairs).toEqual([
      expect.objectContaining({
        a: "coderabbit",
        b: "self",
        compared: 1,
        counts: expect.objectContaining({ disagree: 1 }),
      }),
    ]);
  });
});

const cascadeWithSample = (sampled: string) =>
  ({
    type: "cascade",
    reviewers: ["a", "b", "c"],
    escalate_on: { min_severity: "high" },
    sample: { reviewers: [sampled], rate: 1 },
  }) as unknown as Parameters<typeof advance>[1];

describe("review fixes for sampled cascade steps", () => {
  // Protects: copying a finished sample result into a cascade step keeps the chain moving, so
  // the next cascade reviewer starts in the same round instead of waiting for another event.
  it("starts the next cascade reviewer after copying a completed sample with a high finding", () => {
    const steps: ReviewStep[] = [
      { reviewer: "a", role: "primary", state: "completed", findingsCount: 1, maxSeverity: "high" },
      { reviewer: "b", role: "cascade", state: "planned" },
      { reviewer: "c", role: "cascade", state: "planned" },
      { reviewer: "b", role: "sample", state: "completed", findingsCount: 1, maxSeverity: "high" },
    ];
    const r = advance(steps, cascadeWithSample("b"));
    expect(r.steps[1]).toMatchObject({ state: "completed", viaSample: true });
    expect(r.toTrigger).toEqual([2]);
  });

  // Protects: the report counts a review that fills both the sample and a cascade or fallback
  // role once, so sampling does not double a reviewer's runs and findings.
  it("does not count a step that followed the sample in reviewer-quality totals", () => {
    const record = {
      decision: {
        schema: 1,
        repo: "acme/app",
        pr: 7,
        headSha: "h",
        baseSha: "b",
        policyHash: "x",
        mode: "enforce",
        rule: { level: "L3", floor: "L0", matched: [], requireHuman: false, unmatchedFiles: 0 },
        strategyLevel: "L3",
        steps: [
          { reviewer: "self", role: "primary", state: "completed", findingsCount: 0 },
          {
            reviewer: "coderabbit",
            role: "fallback",
            state: "completed",
            findingsCount: 3,
            viaSample: true,
          },
          { reviewer: "coderabbit", role: "sample", state: "completed", findingsCount: 3 },
        ],
        triage: { ok: true, proposedLevel: "L2", reasons: [] },
        gate: { reasons: [] },
        missCandidate: false,
        updatedAt: "2026-12-14T00:00:00Z",
      } as unknown as DecisionRecord["decision"],
      labels: [],
      source: "replay",
    } as DecisionRecord;
    const cr = buildQuality([record]).reviewers.find((r) => r.name === "coderabbit");
    expect(cr).toMatchObject({ runs: 1, completed: 1, findings: 3 });
  });
});
