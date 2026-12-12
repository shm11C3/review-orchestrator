import { describe, expect, it, vi } from "vitest";
import { CodeRabbitReviewer } from "../src/adapters/coderabbit.js";
import { SelfReviewer } from "../src/adapters/self.js";
import type { ReviewerAdapter } from "../src/adapters/types.js";
import { extractDecision } from "../src/core/decision.js";
import { handlePullRequest, NoPolicyError } from "../src/engine/handle.js";
import { FakeGitHub, FakeLlm, file, REPO } from "./fakes.js";
import { POLICY_YAML } from "./policy-fixture.js";

const NOW = () => new Date("2026-11-29T00:00:00Z");

function setup(policyYaml = POLICY_YAML, severity = "low") {
  const gh = new FakeGitHub();
  gh.files.set("base:.review-policy.yaml", policyYaml);
  const triage = new FakeLlm({
    triage: { proposed_level: "L3", reasons: ["api"], confidence: 0.9 },
  });
  const review = new FakeLlm({
    review: {
      summary: "ok",
      findings: [{ path: "a.ts", line: 3, severity, title: "nit", body: "" }],
    },
  });
  const adapters = new Map<string, ReviewerAdapter>([
    ["self", new SelfReviewer("self", review, 50_000)],
    [
      "coderabbit",
      new CodeRabbitReviewer("coderabbit", {
        adapter: "coderabbit",
        trigger: "comment",
        label: "coderabbit-review",
        bot_login: "coderabbitai[bot]",
        budget: { max_per_head: 1, debounce_seconds: 0 },
      }),
    ],
  ]);
  const run = (number: number, extra = {}) =>
    handlePullRequest({
      gh,
      repo: REPO,
      number,
      env: {},
      llmFactory: () => triage,
      adapters,
      now: NOW,
      sleep: async () => {},
      ...extra,
    });
  return { gh, triage, review, run };
}

describe("handlePullRequest (enforce mode)", () => {
  it("routes an API change to CodeRabbit, waits, then passes once it has reviewed", async () => {
    const { gh, run } = setup();
    const pr = gh.addPr(7, [file("apps/api/src/server.ts")]);

    const first = await run(7);
    expect(first.decision.resolution.finalLevel).toBe("L3");
    expect(first.decision.gate.conclusion).toBe("pending");
    expect(pr.comments.filter((c) => c.body.startsWith("@coderabbitai review"))).toHaveLength(1);
    expect(gh.checkRuns[0]?.status).toBe("in_progress");
    expect(pr.pull.labels).toContain("risk:L3");

    // CodeRabbit posts its review; the review event re-runs the action.
    pr.reviews.push({
      id: 99,
      userLogin: "coderabbitai[bot]",
      state: "COMMENTED",
      commitId: "head7",
      submittedAt: "2026-11-29T00:05:00Z",
    });
    pr.reviewComments[99] = 4;
    const second = await run(7);
    expect(second.reused).toBe(true);
    expect(second.decision.gate.conclusion).toBe("success");
    expect(second.decision.steps[0]).toMatchObject({ state: "completed", findingsCount: 4 });
    expect(gh.checkRuns).toHaveLength(1);
    expect(gh.checkRuns[0]).toMatchObject({ status: "completed", conclusion: "success" });
    // Not triggered twice for the same commit.
    expect(pr.comments.filter((c) => c.body.startsWith("@coderabbitai review"))).toHaveLength(1);
    expect(extractDecision(gh.checkRuns[0]?.summary)?.pr).toBe(7);
  });

  it("falls back to self review when CodeRabbit reports a limit, and blocks at L3", async () => {
    const { gh, run } = setup();
    const pr = gh.addPr(8, [file("apps/api/src/server.ts")]);
    await run(8);
    // An old summary comment with the marker, from before the trigger, must not count.
    pr.comments.push({
      userLogin: "coderabbitai[bot]",
      body: "<!-- This is an auto-generated comment: rate limited by coderabbit.ai -->",
      createdAt: "2026-11-28T00:00:00Z",
    });
    expect((await run(8)).decision.steps[0]?.state).toBe("triggered");
    pr.comments.push({
      userLogin: "coderabbitai[bot]",
      body: "<!-- This is an auto-generated comment: rate limited by coderabbit.ai -->\nPlease wait.",
      createdAt: "2026-11-29T00:01:00Z",
    });
    const r = await run(8);
    expect(r.decision.steps.map((s) => `${s.reviewer}:${s.state}`)).toEqual([
      "coderabbit:unavailable",
      "self:completed",
    ]);
    expect(r.decision.gate.conclusion).toBe("action_required");
    expect(
      gh.commentReviews.some((rv) => rv.body.includes("review-orchestrator:self-review")),
    ).toBe(true);
  });

  it("skips review for docs and passes immediately", async () => {
    const { gh, run } = setup();
    gh.addPr(10, [file("docs/guide.md")]);
    const r = await run(10, { noLlm: true });
    expect(r.decision.resolution.finalLevel).toBe("L0");
    expect(r.decision.gate.conclusion).toBe("success");
    expect(r.decision.steps).toEqual([]);
  });

  it("lets triage raise a docs change", async () => {
    const { gh, run } = setup(); // the fake triage proposes L3
    gh.addPr(9, [file("docs/guide.md")]);
    expect((await run(9)).decision.resolution.finalLevel).toBe("L3");
  });

  it("requires a maintainer approval on the current head for workflow changes", async () => {
    const { gh, run } = setup();
    const pr = gh.addPr(11, [file(".github/workflows/ci.yml")]);
    pr.reviews.push({
      id: 1,
      userLogin: "coderabbitai[bot]",
      state: "COMMENTED",
      commitId: "head11",
      submittedAt: "2026-11-29T00:00:00Z",
    });
    pr.reviews.push({
      id: 2,
      userLogin: "boss",
      state: "APPROVED",
      commitId: "old",
      submittedAt: "2026-11-28T00:00:00Z",
    });
    const r = await run(11, { noLlm: true });
    expect(r.decision.gate.conclusion).toBe("action_required");
    pr.reviews.push({
      id: 3,
      userLogin: "boss",
      state: "APPROVED",
      commitId: "head11",
      submittedAt: "2026-11-29T01:00:00Z",
    });
    expect((await run(11, { noLlm: true })).decision.gate.conclusion).toBe("success");
  });

  it("reads the policy from the base commit and fails loudly without one", async () => {
    const { gh, run } = setup();
    gh.files.clear();
    gh.addPr(12, [file("a.ts")]);
    await expect(run(12)).rejects.toBeInstanceOf(NoPolicyError);
  });

  it("falls back to the built-in policy when asked: labels only, nothing gated", async () => {
    const { gh, run } = setup();
    gh.files.clear();
    const pr = gh.addPr(14, [file(".github/workflows/ci.yml")]);
    const r = await run(14, { builtinPolicyWhenMissing: true, noLlm: true });
    expect(r.decision).toMatchObject({ policySource: "builtin", mode: "shadow" });
    expect(r.decision.resolution.finalLevel).toBe("L4");
    expect(r.decision.gate.conclusion).toBe("neutral");
    expect(pr.pull.labels).toContain("risk:L4");
    expect(gh.checkRuns[0]?.summary).toContain("built-in policy");
  });

  it("dry run writes nothing", async () => {
    const { gh, run } = setup();
    const pr = gh.addPr(13, [file("apps/api/src/server.ts")]);
    await run(13, { dryRun: true });
    expect(gh.checkRuns).toHaveLength(0);
    expect(pr.comments).toHaveLength(0);
    expect(pr.pull.labels).toHaveLength(0);
  });
});

describe("handlePullRequest (shadow mode)", () => {
  it("records a downgrade without applying it and observes CodeRabbit instead of triggering it", async () => {
    const { gh, triage, run } = setup(POLICY_YAML.replace("mode: enforce", "mode: shadow"));
    const pr = gh.addPr(20, [file("apps/api/src/routes.ts")]);
    triage.calls.length = 0;
    // A cheap model proposes L2 without evidence: only llm-judgment matches.
    Object.assign(triage, {
      generateJson: async () => ({
        proposed_level: "L2",
        reasons: ["small"],
        confidence: 0.5,
      }),
    });
    const r = await run(20);
    expect(r.decision.resolution).toMatchObject({ finalLevel: "L3", applied: false });
    expect(r.decision.resolution.downgrade).toMatchObject({
      reason: "shadow",
      className: "llm-judgment",
      targetLevel: "L2",
    });
    expect(r.decision.gate.conclusion).toBe("neutral");
    expect(pr.comments).toHaveLength(0);
    expect(pr.pull.labels).toEqual(expect.arrayContaining(["risk:L3", "rv:class:llm-judgment"]));
    expect(gh.checkRuns[0]).toMatchObject({ status: "completed", conclusion: "neutral" });

    // CodeRabbit's own auto review arrives with findings: the shadow downgrade becomes a
    // miss candidate, because lowering would have skipped this review.
    pr.reviews.push({
      id: 5,
      userLogin: "coderabbitai[bot]",
      state: "COMMENTED",
      commitId: "head20",
      submittedAt: "2026-11-29T00:03:00Z",
    });
    pr.reviewComments[5] = 2;
    const r2 = await run(20);
    expect(r2.decision.missCandidate).toBe(true);
    expect(pr.pull.labels).toContain("review-miss:candidate");
  });
  it("marks CodeRabbit unavailable when its own auto review was rate limited", async () => {
    const { gh, run } = setup(POLICY_YAML.replace("mode: enforce", "mode: shadow"));
    const pr = gh.addPr(21, [file("apps/api/src/routes.ts")]);
    // CodeRabbit's summary comment is created before the action runs and edited later.
    pr.comments.push({
      userLogin: "coderabbitai[bot]",
      body: "<!-- This is an auto-generated comment: rate limited by coderabbit.ai -->",
      createdAt: "2026-11-28T23:59:00Z",
    });
    const r = await run(21, { noLlm: true });
    expect(r.decision.steps.map((s) => `${s.reviewer}:${s.state}`)).toEqual([
      "coderabbit:unavailable",
      "self:completed",
    ]);
    expect(r.decision.gate).toMatchObject({
      conclusion: "neutral",
      enforcedConclusion: "action_required",
    });
  });
});

const approve = (gh: FakeGitHub, n: number, by: string) =>
  gh.prs.get(n)?.reviews.push({
    id: 500 + n,
    userLogin: by,
    state: "APPROVED",
    commitId: `head${n}`,
    submittedAt: "2026-11-29T00:10:00Z",
  });

describe("block_on (gate holds on serious findings)", () => {
  const BLOCKING = POLICY_YAML.replace(
    "L3: { type: review, reviewers: [coderabbit], fallback: self }",
    "L3: { type: review, reviewers: [self], block_on: { min_severity: high } }",
  ).concat("approval:\n  bot: when_gate_passes\n  human: [review]\n");
  it("holds the gate and the bot approval on a high finding until a maintainer approves", async () => {
    const { gh, run } = setup(BLOCKING, "high");
    gh.addPr(30, [file("apps/api/src/server.ts")]);
    const blocked = await run(30, { botLogin: gh.botLogin });
    expect(blocked.decision.gate).toMatchObject({
      conclusion: "action_required",
      humanRequired: true,
      humanApproved: false,
    });
    expect(blocked.decision.gate.reasons.join(" ")).toContain("self reported a high finding");
    expect(gh.createdReviews).toHaveLength(0);

    approve(gh, 30, "boss");
    const cleared = await run(30, { botLogin: gh.botLogin });
    expect(cleared.decision.gate.conclusion).toBe("success");
    expect(cleared.decision.gate.reasons.join(" ")).toContain("cleared by maintainer approval");
    expect(gh.createdReviews).toHaveLength(1);
  });

  it("is only neutral in shadow mode, with the cause still visible", async () => {
    const { gh, run } = setup(BLOCKING.replace("mode: enforce", "mode: shadow"), "high");
    gh.addPr(31, [file("apps/api/src/server.ts")]);
    const r = await run(31, { botLogin: gh.botLogin });
    expect(r.decision.gate).toMatchObject({
      conclusion: "neutral",
      enforcedConclusion: "action_required",
    });
    expect(r.decision.gate.reasons.join(" ")).toContain("a maintainer must approve");
  });

  it("passes and bot-approves when the finding is below the threshold", async () => {
    const { gh, run } = setup(BLOCKING, "medium");
    gh.addPr(32, [file("apps/api/src/server.ts")]);
    const r = await run(32, { botLogin: gh.botLogin });
    expect(r.decision.gate).toMatchObject({ conclusion: "success", humanRequired: false });
    expect(gh.createdReviews).toHaveLength(1);
  });

  it("is not cleared by an approval from someone who is not a maintainer", async () => {
    const { gh, run } = setup(BLOCKING, "critical");
    gh.addPr(33, [file("apps/api/src/server.ts")]);
    await run(33);
    approve(gh, 33, "mallory");
    const r = await run(33);
    expect(r.decision.gate.conclusion).toBe("action_required");
  });
});

const crReview = (state: string) => ({
  id: 77,
  userLogin: "coderabbitai[bot]",
  state,
  commitId: "head40",
  submittedAt: "2026-11-29T00:05:00Z",
});

describe("block_on change_requests (CodeRabbit requested changes)", () => {
  const BLOCKING = POLICY_YAML.replace(
    "L3: { type: review, reviewers: [coderabbit], fallback: self }",
    "L3: { type: review, reviewers: [coderabbit], fallback: self, block_on: {} }",
  ).concat("approval:\n  bot: when_gate_passes\n  human: [review]\n");

  it("holds the gate on a CHANGES_REQUESTED CodeRabbit review until a maintainer approves", async () => {
    const { gh, run } = setup(BLOCKING);
    const pr = gh.addPr(40, [file("apps/api/src/server.ts")]);
    await run(40, { botLogin: gh.botLogin });
    pr.reviews.push(crReview("CHANGES_REQUESTED"));
    pr.reviewComments[77] = 3;

    const held = await run(40, { botLogin: gh.botLogin });
    expect(held.decision.steps[0]).toMatchObject({ state: "completed", changesRequested: true });
    expect(held.decision.gate.conclusion).toBe("action_required");
    expect(held.decision.gate.reasons.join(" ")).toContain("coderabbit requested changes");
    expect(gh.createdReviews).toHaveLength(0);

    approve(gh, 40, "boss");
    const cleared = await run(40, { botLogin: gh.botLogin });
    expect(cleared.decision.gate.conclusion).toBe("success");
  });

  it("holds when CodeRabbit requests changes after an earlier comment-only review on the same head", async () => {
    // A completed step is re-read, so a later change request cannot slip past block_on.
    const { gh, run } = setup(BLOCKING);
    const pr = gh.addPr(41, [file("apps/api/src/server.ts")]);
    await run(41);
    pr.reviews.push(crReview("COMMENTED"));
    expect((await run(41)).decision.gate.conclusion).toBe("success");

    pr.reviews.push({
      ...crReview("CHANGES_REQUESTED"),
      id: 78,
      submittedAt: "2026-11-29T00:09:00Z",
    });
    pr.reviewComments[78] = 2;
    const held = await run(41);
    expect(held.decision.steps[0]).toMatchObject({ changesRequested: true, findingsCount: 2 });
    expect(held.decision.gate.conclusion).toBe("action_required");
  });

  it("does not hold on a COMMENTED CodeRabbit review, however many findings it has", async () => {
    const { gh, run } = setup(BLOCKING);
    const pr = gh.addPr(40, [file("apps/api/src/server.ts")]);
    await run(40);
    pr.reviews.push(crReview("COMMENTED"));
    pr.reviewComments[77] = 9;
    const r = await run(40);
    expect(r.decision.steps[0]?.changesRequested).toBeUndefined();
    expect(r.decision.gate.conclusion).toBe("success");
  });
});

const summary = (gh: FakeGitHub) => gh.checkRuns.at(-1)?.summary ?? "";

describe("policy source in the review-gate check", () => {
  const NEWER = POLICY_YAML.replace("default_level: L2", "default_level: L3");

  it("shows the base commit and policy hash that judged the PR", async () => {
    const { gh, run } = setup();
    gh.addPr(50, [file("apps/api/src/server.ts")]);
    const r = await run(50);
    expect(summary(gh)).toContain("| Base commit | `base` |");
    expect(summary(gh)).toContain(`\`${r.decision.policyHash.slice(7, 19)}\``);
    expect(summary(gh)).not.toContain("update or rebase");
  });

  it("does not read the policy again when the base already is the default branch head", async () => {
    const { gh, run } = setup();
    gh.addPr(51, [file("apps/api/src/server.ts")]);
    const reads = vi.spyOn(gh, "getFileText");
    await run(51);
    expect(gh.defaultBranchCalls).toBe(1);
    expect(reads.mock.calls.filter(([, , ref]) => ref !== "base")).toHaveLength(0);
  });

  it("tells the maintainer when the default branch has a different policy, and how to pick it up", async () => {
    const { gh, run } = setup();
    gh.addPr(52, [file("apps/api/src/server.ts")]);
    gh.defaultBranchHead = { branch: "main", sha: "newer1234567" };
    gh.files.set("newer1234567:.review-policy.yaml", NEWER);
    const r = await run(52);
    expect(summary(gh)).toContain("judged by the policy at its base commit");
    expect(summary(gh)).toContain("`newer12`");
    expect(summary(gh)).toContain("update or rebase this branch");
    // Display only: the decision itself is still made by the base policy.
    expect(r.decision.resolution.finalLevel).toBe("L3");
  });

  it("stays quiet when the default branch moved but its policy is unchanged", async () => {
    const { gh, run } = setup();
    gh.addPr(53, [file("apps/api/src/server.ts")]);
    gh.defaultBranchHead = { branch: "main", sha: "newer1234567" };
    gh.files.set("newer1234567:.review-policy.yaml", POLICY_YAML);
    await run(53);
    expect(summary(gh)).not.toContain("update or rebase");
  });

  it("never fails the run when the default branch cannot be read", async () => {
    const { gh, run } = setup();
    gh.addPr(54, [file("apps/api/src/server.ts")]);
    gh.defaultBranchHead = null;
    const r = await run(54);
    expect(r.decision.gate.conclusion).toBe("pending");
    expect(summary(gh)).not.toContain("update or rebase");
  });

  it("drops the note once the policy matches again on a later run", async () => {
    const { gh, run } = setup();
    gh.addPr(55, [file("apps/api/src/server.ts")]);
    gh.defaultBranchHead = { branch: "main", sha: "newer1234567" };
    gh.files.set("newer1234567:.review-policy.yaml", NEWER);
    await run(55);
    expect(summary(gh)).toContain("update or rebase");
    gh.defaultBranchHead = { branch: "main", sha: "base" };
    await run(55);
    expect(summary(gh)).not.toContain("update or rebase");
  });
});
