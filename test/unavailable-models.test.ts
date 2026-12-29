import { describe, expect, it } from "vitest";
import { SelfReviewer } from "../src/adapters/self.js";
import type { ReviewerAdapter } from "../src/adapters/types.js";
import { evaluateGate, missingReview } from "../src/core/strategy.js";
import type { ReviewStep } from "../src/core/types.js";
import { handlePullRequest } from "../src/engine/handle.js";
import { botApprovalExclusion } from "../src/engine/publish.js";
import { loadPolicy } from "../src/policy/load.js";
import type { StrategyConfig } from "../src/policy/schema.js";
import { FakeGitHub, FakeLlm, file, REPO } from "./fakes.js";
import { POLICY_YAML } from "./policy-fixture.js";

// Matches the docs rule: L0, which has no reviewer.
const DOCS = "docs/guide.md";
const down = () => new Error("400 You have reached your specified API usage limits");
const answers = (level: string) => ({
  proposed_level: level,
  reasons: ["x"],
  confidence: 0.9,
  requires_maintainer: false,
});

function setup({ yaml = POLICY_YAML, path = DOCS } = {}) {
  const gh = new FakeGitHub();
  gh.files.set("base:.review-policy.yaml", yaml);
  const pr = gh.addPr(1, [file(path)]);
  const review = new FakeLlm({
    review: { summary: "ok", verdict: "approve", verdict_reason: "fine", findings: [] },
  });
  const adapters = new Map<string, ReviewerAdapter>([
    ["self", new SelfReviewer("self", review, 50_000)],
  ]);
  const run = async (triage: unknown, extra = {}) => {
    const llm = new FakeLlm({ triage });
    const r = await handlePullRequest({
      gh,
      repo: REPO,
      number: 1,
      env: {},
      adapters,
      llmFactory: () => llm,
      ...extra,
    });
    if (!("decision" in r)) throw new Error("skipped");
    return { decision: r.decision, asked: llm.calls.length };
  };
  const approve = () =>
    pr.reviews.push({
      id: 900,
      userLogin: "boss",
      state: "APPROVED",
      commitId: pr.pull.headSha,
      submittedAt: new Date().toISOString(),
    });
  return { gh, pr, run, approve, policy: loadPolicy(yaml, {}).policy };
}

describe("a failed triage at a level without a reviewer", () => {
  // Protects: a change triage would have raised does not pass unread during an outage.
  it("waits for a maintainer, says why, and the approval clears it", async () => {
    const t = setup();
    const { decision } = await t.run(down());
    expect(decision.strategyLevel).toBe("L0");
    expect(decision.gate).toMatchObject({
      conclusion: "action_required",
      awaitingMaintainer: true,
      headline: "Needs maintainer approval (review level not judged)",
    });
    expect(t.pr.comments.at(-1)?.body).toContain("triage failed, so nobody checked");
    expect(botApprovalExclusion(decision, t.policy)).toBe("needs a maintainer");

    t.approve();
    const cleared = await t.run(answers("L3"), { existingOnly: true });
    expect(cleared.decision.gate.conclusion).toBe("success");
    // Approved: a later full run keeps it and does not ask triage again.
    const later = await t.run(answers("L3"));
    expect(later.asked).toBe(0);
    expect(later.decision.gate.conclusion).toBe("success");
  });

  // Protects: when the model works again, a rerun is enough; nobody has to approve.
  it("asks triage again on the next run for the same commit", async () => {
    const t = setup();
    await t.run(down());
    const passed = await t.run(answers("L0"));
    expect(passed.asked).toBe(1);
    expect(passed.decision.gate.conclusion).toBe("success");
    expect((await t.run(answers("L0"))).asked).toBe(0);
  });

  // Protects: the raise that the failed triage missed takes effect.
  it("raises the level when the repeated triage says so", async () => {
    const t = setup();
    await t.run(down());
    const { decision } = await t.run(answers("L1"));
    expect(decision.strategyLevel).toBe("L1");
    expect(decision.steps[0]).toMatchObject({ reviewer: "self", state: "completed" });
  });

  // Protects: the job without credentials keeps the recorded decision.
  it("does not decide again in a run that only advances a decision", async () => {
    const t = setup();
    await t.run(down());
    const { decision, asked } = await t.run(answers("L0"), { existingOnly: true });
    expect(asked).toBe(0);
    expect(decision.gate.conclusion).toBe("action_required");
  });

  it("does not hold a change that a reviewer reads anyway", async () => {
    const t = setup({ path: "test/a.test.ts" });
    const { decision } = await t.run(down());
    expect(decision.steps.length).toBeGreaterThan(0);
    expect(decision.gate.reasons.join()).not.toContain("triage failed");
  });

  it("does not hold a replay without the model, or a policy without triage", async () => {
    expect((await setup().run(down(), { noLlm: true })).decision.gate.conclusion).toBe("success");
    const none = POLICY_YAML.replace(/triage:\n( {2}.*\n)+/, "");
    expect(none).not.toContain("triage:");
    expect((await setup({ yaml: none }).run(down())).decision.gate.conclusion).toBe("success");
  });

  // Protects: `approval.human: [merge]` leaves it to whoever merges, as with `require_human`.
  it("leaves it to the merge when merging is the approval", async () => {
    const t = setup({ yaml: `${POLICY_YAML}\napproval:\n  human: [merge]\n` });
    const { decision } = await t.run(down());
    expect(decision.gate).toMatchObject({ conclusion: "success", humanAtMerge: true });
    expect(botApprovalExclusion(decision, t.policy)).toBe("needs a maintainer");
  });
});

const s = (reviewer: string, role: ReviewStep["role"], state: ReviewStep["state"]) =>
  ({ reviewer, role, state }) as ReviewStep;
const gate = (
  strategy: unknown,
  steps: ReviewStep[],
  level: "L2" | "L3",
  extra: { humanApproved?: boolean; humanAtMerge?: boolean } = {},
) =>
  evaluateGate({
    level,
    strategy: strategy as StrategyConfig,
    steps,
    humanRequired: true,
    humanApproved: false,
    mode: "enforce",
    ...extra,
  });

describe("a commit nobody reviewed because the reviewers were unavailable", () => {
  const handoff = { type: "handoff", reviewers: ["cr", "claude"], wait_minutes: 15 };
  const review = { type: "review", reviewers: ["claude"], fallback: "cr" };
  const later = [
    { ...s("cr", "primary", "completed"), reviewedHead: "old" },
    s("claude", "cascade", "unavailable"),
  ];
  const both = [s("claude", "primary", "unavailable"), s("cr", "fallback", "unavailable")];

  // Protects: an outage is no dead end; a maintainer reads the commit instead.
  it("waits for a maintainer, whose approval clears it", () => {
    for (const [strategy, steps, level] of [
      [handoff, later, "L3"],
      [review, both, "L2"],
      [review, both, "L3"],
    ] as const) {
      expect(gate(strategy, steps, level)).toMatchObject({
        conclusion: "action_required",
        awaitingMaintainer: true,
      });
      const cleared = gate(strategy, steps, level, { humanApproved: true });
      expect(cleared.conclusion).toBe("success");
      expect(cleared.reasons.join()).toContain("cleared by maintainer approval");
      const merge = gate(strategy, steps, level, { humanAtMerge: true });
      expect(merge.conclusion).toBe("action_required");
      expect(merge.awaitingMaintainer).toBeUndefined();
    }
  });

  // Protects: the approval replaces a missing review, not a request for changes.
  it("still holds when a reviewer asked for changes", () => {
    const asked = [
      { ...s("a", "primary", "completed"), verdict: "request_changes" as const },
      s("claude", "primary", "unavailable"),
    ];
    const two = { type: "review", reviewers: ["a", "claude"] };
    expect(gate(two, asked, "L3", { humanApproved: true }).conclusion).toBe("action_required");
  });

  // Protects: a cascade after a serious finding, and a fallback from L3 up, hold as before.
  it("does not clear the holds that are not an outage of every reviewer", () => {
    const cascade = {
      type: "cascade",
      reviewers: ["a", "b"],
      escalate_on: { min_severity: "high" },
    } as unknown as StrategyConfig;
    const escalated = [
      { ...s("a", "primary", "completed"), maxSeverity: "high" as const },
      s("b", "cascade", "unavailable"),
    ];
    const fallback = [s("claude", "primary", "unavailable"), s("cr", "fallback", "completed")];
    expect(missingReview(cascade, escalated, "L3")).toBeUndefined();
    expect(gate(cascade, escalated, "L3", { humanApproved: true }).conclusion).toBe(
      "action_required",
    );
    expect(gate(review, fallback, "L3", { humanApproved: true }).conclusion).toBe(
      "action_required",
    );
  });
});
