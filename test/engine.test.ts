import { describe, expect, it, vi } from "vitest";
import { CodeRabbitReviewer } from "../src/adapters/coderabbit.js";
import { SelfReviewer } from "../src/adapters/self.js";
import type { ReviewerAdapter } from "../src/adapters/types.js";
import { extractDecision, renderSummary } from "../src/core/decision.js";
import { patchKey } from "../src/core/patch-key.js";
import type { ChangedFile, Decision } from "../src/core/types.js";
import {
  handlePullRequest,
  hasLlmReviewWithoutVerdict,
  NoPolicyError,
} from "../src/engine/handle.js";
import { mergeFromEvent, recordMerge } from "../src/engine/merge.js";
import { placeholderMarker } from "../src/engine/supersede.js";
import { FakeGitHub, FakeLlm, file, REPO } from "./fakes.js";
import { POLICY_YAML } from "./policy-fixture.js";
import { loadPolicy } from "../src/policy/load.js";

const NOW = () => new Date("2026-11-29T00:00:00Z");

function setup(
  policyYaml = POLICY_YAML,
  severity = "low",
  verdict = "approve",
  findingPath = "apps/api/src/server.ts",
) {
  const gh = new FakeGitHub();
  gh.files.set("base:.review-policy.yaml", policyYaml);
  const triage = new FakeLlm({
    triage: { proposed_level: "L3", reasons: ["api"], confidence: 0.9, requires_maintainer: false },
  });
  const review = new FakeLlm({
    review: {
      summary: "ok",
      verdict,
      verdict_reason: verdict === "approve" ? "fine" : "needs a fix",
      findings: [
        { path: findingPath, line: 3, severity, title: "nit", body: "", evidence: "-a\n+b" },
      ],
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
    expect(pr.pull.labels).toContain("review:L3");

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
    expect(pr.pull.labels).toContain("review:L4");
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
    expect(pr.pull.labels).toEqual(expect.arrayContaining(["review:L3", "rv:class:llm-judgment"]));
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

const withApproval = (extra: string, human = "[merge]") =>
  `${POLICY_YAML}approval:\n  bot: when_gate_passes\n  human: ${human}\n${extra}`;
const WORKFLOW = ".github/workflows/ci.yml";
const coderabbitDone = (gh: FakeGitHub, n: number) =>
  gh.prs.get(n)?.reviews.push({
    id: 900 + n,
    userLogin: "coderabbitai[bot]",
    state: "COMMENTED",
    commitId: `head${n}`,
    submittedAt: "2026-11-29T00:00:00Z",
  });

describe("Claude's verdict decides the gate and the bot approval (ADR 0016)", () => {
  // Protects: the gate follows the LLM reviewer's own judgment, not only its severities.
  it("approves a change whose reviewer approved, and holds one whose reviewer asked for changes", async () => {
    const ok = setup(withApproval(""), "low", "approve");
    ok.gh.addPr(60, [file("src/components/Button.tsx")]);
    const approved = await ok.run(60, { noLlm: true, botLogin: ok.gh.botLogin });
    expect(approved.decision.steps[0]).toMatchObject({ verdict: "approve" });
    expect(approved.decision.gate.conclusion).toBe("success");
    expect(ok.gh.createdReviews).toHaveLength(1);
    expect(ok.gh.createdReviews[0]?.body).toContain("self: approve");

    const no = setup(withApproval(""), "low", "request_changes");
    no.gh.addPr(61, [file("src/components/Button.tsx")]);
    const held = await no.run(61, { noLlm: true, botLogin: no.gh.botLogin });
    expect(held.decision.gate.conclusion).toBe("action_required");
    expect(held.decision.gate.reasons.join(" ")).toContain("self requested changes: needs a fix");
    expect(no.gh.createdReviews).toHaveLength(0);
  });

  // Protects: shadow mode never gates, even on a verdict, but still shows why.
  it("is only neutral in shadow mode", async () => {
    const { gh, run } = setup(
      withApproval("").replace("mode: enforce", "mode: shadow"),
      "low",
      "request_changes",
    );
    gh.addPr(62, [file("src/components/Button.tsx")]);
    const r = await run(62, { noLlm: true, botLogin: gh.botLogin });
    expect(r.decision.gate).toMatchObject({
      conclusion: "neutral",
      enforcedConclusion: "action_required",
    });
    expect(gh.createdReviews).toHaveLength(0);
  });

  // Protects: a level with no reviewers passes at once, so the bot approves it mechanically.
  it("approves a skip level mechanically in enforce mode, never in shadow mode", async () => {
    const enforce = setup(withApproval(""));
    enforce.gh.addPr(63, [file("docs/guide.md")]);
    await enforce.run(63, { noLlm: true, botLogin: enforce.gh.botLogin });
    expect(enforce.gh.createdReviews).toHaveLength(1);

    const shadow = setup(withApproval("").replace("mode: enforce", "mode: shadow"));
    shadow.gh.addPr(64, [file("docs/guide.md")]);
    await shadow.run(64, { noLlm: true, botLogin: shadow.gh.botLogin });
    expect(shadow.gh.createdReviews).toHaveLength(0);
  });
});

describe("approval.human: [merge] (a maintainer decides at merge)", () => {
  // Protects: the gate never waits for a maintainer, yet the decision says who decides.
  it("does not wait for a maintainer on require_human, and records humanAtMerge", async () => {
    const { gh, run } = setup(withApproval(""));
    gh.addPr(70, [file(WORKFLOW)]);
    coderabbitDone(gh, 70);
    const r = await run(70, { noLlm: true, botLogin: gh.botLogin });
    expect(r.decision.gate).toMatchObject({
      conclusion: "success",
      humanRequired: true,
      humanApproved: false,
      humanAtMerge: true,
    });
    expect(r.decision.gate.reasons.join(" ")).toContain("a maintainer decides at merge");
    expect(r.decision.gate.reasons.join(" ")).not.toContain("approval required");
    expect(gh.checkRuns[0]).not.toHaveProperty("actions");
  });

  // Protects: the bot never stands in for the human on a require_human change, unless the
  // policy opts in explicitly.
  it("never bot-approves a require_human change unless bot_approves_require_human is set", async () => {
    const off = setup(withApproval(""));
    off.gh.addPr(71, [file(WORKFLOW)]);
    coderabbitDone(off.gh, 71);
    await off.run(71, { noLlm: true, botLogin: off.gh.botLogin });
    expect(off.gh.createdReviews).toHaveLength(0);

    const on = setup(withApproval("  bot_approves_require_human: true\n"));
    on.gh.addPr(72, [file(WORKFLOW)]);
    coderabbitDone(on.gh, 72);
    await on.run(72, { noLlm: true, botLogin: on.gh.botLogin });
    expect(on.gh.createdReviews).toHaveLength(1);
  });

  // Protects: changes to the policy or the prompts are never approved by the bot, flag or not.
  it("never bot-approves a policy-self change, even with the flag", async () => {
    const yaml = withApproval("  bot_approves_require_human: true\n").replace(
      "rules:\n",
      'rules:\n  - name: policy-self\n    paths: [".review-policy.yaml"]\n    level: L1\n',
    );
    const { gh, run } = setup(yaml);
    gh.addPr(73, [file(".review-policy.yaml")]);
    const r = await run(73, { noLlm: true, botLogin: gh.botLogin });
    expect(r.decision.gate.conclusion).toBe("success");
    expect(gh.createdReviews).toHaveLength(0);
  });

  // Protects: a policy change left to the maintainer at merge has no approval to carry, so the
  // opt-in for policy changes does not let the bot approve it either.
  it("does not bot-approve a policy change decided at merge, even with both flags", async () => {
    const yaml = withApproval(
      "  bot_approves_require_human: true\n  bot_approves_policy_changes: true\n",
    ).replace(
      "rules:\n",
      'rules:\n  - name: policy-self\n    paths: [".review-policy.yaml"]\n    level: L4\n    require_human: true\n',
    );
    const { gh, run } = setup(yaml);
    gh.addPr(76, [file(".review-policy.yaml")]);
    coderabbitDone(gh, 76);
    const r = await run(76, { noLlm: true, botLogin: gh.botLogin });
    expect(r.decision.gate).toMatchObject({ conclusion: "success", humanAtMerge: true });
    expect(gh.createdReviews).toHaveLength(0);
  });

  // Protects: a block_on hold or a request_changes verdict still stops the gate; only the
  // wait for an approval is gone (the human may still merge).
  it("keeps block_on and request_changes as action_required, without asking for approval", async () => {
    const blocking = withApproval("").replace(
      "L3: { type: review, reviewers: [coderabbit], fallback: self }",
      "L3: { type: review, reviewers: [self], block_on: { min_severity: high } }",
    );
    const held = setup(blocking, "high");
    held.gh.addPr(74, [file("apps/api/src/server.ts")]);
    const r = await held.run(74, { botLogin: held.gh.botLogin });
    expect(r.decision.gate).toMatchObject({ conclusion: "action_required", humanAtMerge: true });
    const text = r.decision.gate.reasons.join(" ");
    expect(text).toContain("self reported a high finding");
    expect(text).toContain("a maintainer decides at merge");
    expect(text).not.toContain("must approve");
    expect(held.gh.createdReviews).toHaveLength(0);
  });

  // Protects: what an approval cannot clear (a request for changes) is still a failed gate:
  // a completed action_required check run and a failure status, not the pending of a gate
  // that only waits for a maintainer.
  it("reports a request for changes as failed, not as waiting", async () => {
    const { gh, run } = setup(withApproval(""), "low", "request_changes");
    gh.addPr(76, [file("src/components/Button.tsx")]);
    const r = await run(76, { noLlm: true, botLogin: gh.botLogin });
    expect(r.decision.gate.conclusion).toBe("action_required");
    expect(r.decision.gate.awaitingMaintainer).toBeUndefined();
    expect(gh.checkRuns[0]).toMatchObject({
      status: "completed",
      conclusion: "action_required",
      title: "L1: self requested changes",
    });
    expect(gh.statusOf("head76", "review-gate")?.state).toBe("failure");
  });

  // Protects: `merge` combined with an explicit method still lets that approval clear a hold.
  it("still honours an explicit approval when combined with another method", async () => {
    const { gh, run } = setup(withApproval("", "[merge, review]"));
    gh.addPr(75, [file(WORKFLOW)]);
    coderabbitDone(gh, 75);
    approve(gh, 75, "boss");
    const r = await run(75, { noLlm: true, botLogin: gh.botLogin });
    expect(r.decision.gate).toMatchObject({ conclusion: "success", humanApproved: true });
    expect(r.decision.gate.humanAtMerge).toBeUndefined();
  });
});

describe("recording the merge (ADR 0016)", () => {
  // Protects: a merge only appends to the log: no re-evaluation, no reviewer, no LLM call,
  // and the check's conclusion stays what it was.
  it("appends merge to the decision without reviewing again", async () => {
    const { gh, triage, review, run } = setup(withApproval(""), "low", "request_changes");
    const pr = gh.addPr(80, [file("src/components/Button.tsx")]);
    await run(80, { noLlm: true, botLogin: gh.botLogin });
    const triageCalls = triage.calls.length;
    const reviewCalls = review.calls.length;
    const reviewsBefore = gh.commentReviews.length;
    const checkBefore = gh.checkRuns[0];

    const merged = await recordMerge({
      gh,
      repo: REPO,
      number: 80,
      by: "boss",
      at: "2026-12-12T01:00:00Z",
    });
    expect(merged?.merge).toEqual({
      by: "boss",
      at: "2026-12-12T01:00:00Z",
      gateConclusion: "action_required",
      verdicts: { self: "request_changes" },
    });
    expect(triage.calls).toHaveLength(triageCalls);
    expect(review.calls).toHaveLength(reviewCalls);
    expect(gh.commentReviews).toHaveLength(reviewsBefore);
    expect(pr.comments).toHaveLength(0);
    expect(gh.checkRuns).toHaveLength(1);
    expect(gh.checkRuns[0]).toMatchObject({
      id: checkBefore?.id,
      status: "completed",
      conclusion: "action_required",
    });
    expect(extractDecision(gh.checkRuns[0]?.summary)).toMatchObject({
      merge: { by: "boss" },
      gate: { conclusion: "action_required" },
    });
    expect(gh.checkRuns[0]?.summary).toContain("**Merged** by @boss");

    // Recording twice changes nothing.
    expect(await recordMerge({ gh, repo: REPO, number: 80, by: "x", at: "later" })).toBeNull();
  });

  // Protects: a pull request merged before it was ever evaluated does not fail the run.
  it("skips quietly when there is no earlier decision", async () => {
    const { gh } = setup();
    gh.addPr(81, [file("a.ts")]);
    const logs: string[] = [];
    const r = await recordMerge({
      gh,
      repo: REPO,
      number: 81,
      by: "boss",
      at: "t",
      log: (m) => logs.push(m),
    });
    expect(r).toBeNull();
    expect(gh.checkRuns).toHaveLength(0);
    expect(logs.join(" ")).toContain("nothing to record");
  });
});

const closed = (pr: Record<string, unknown>) => ({ action: "closed", pull_request: pr });

describe("mergeFromEvent", () => {
  // Protects: only a merge is recorded; closing without merging, and every other event or
  // action, never reaches the review path through this function.
  it("returns who merged and when, ignores an unmerged close, and passes other events on", () => {
    expect(
      mergeFromEvent(
        "pull_request_target",
        closed({ merged: true, merged_at: "t", merged_by: { login: "boss" } }),
      ),
    ).toEqual({ by: "boss", at: "t" });
    expect(mergeFromEvent("pull_request", closed({ merged: false }))).toBe("ignore");
    expect(mergeFromEvent("pull_request_target", { action: "synchronize" })).toBeNull();
    expect(mergeFromEvent("pull_request_review", closed({ merged: true }))).toBeNull();
  });
});

/** A recorded decision with an LLM step (optionally with a verdict) and CodeRabbit. */
const recorded = (verdict?: "approve") =>
  ({
    steps: [
      {
        reviewer: "self",
        role: "primary",
        state: "completed",
        ...(verdict ? { verdict } : {}),
      },
      { reviewer: "coderabbit", role: "cascade", state: "completed" },
    ],
  }) as unknown as Decision;

describe("decisions recorded before LLM verdicts existed", () => {
  // Protects: an upgraded installation never passes the gate on a pre-verdict LLM review.
  it("are not reused when a completed LLM review has no verdict", () => {
    const { policy } = loadPolicy(POLICY_YAML, {});
    expect(hasLlmReviewWithoutVerdict(recorded(), policy)).toBe(true);
    expect(hasLlmReviewWithoutVerdict(recorded("approve"), policy)).toBe(false);
  });
});

const patch = (at: number) => `@@ -${at},2 +${at},3 @@ function old() {\n ctx\n-a\n+b\n+c`;

/** Review PR 70 at head70, then move it to a new head the way a rebase does. */
async function reviewThenRebase(
  opts: { policy?: string; files?: Parameters<typeof file>[1] } = {},
) {
  const t = setup(opts.policy ?? withApproval(""), "low", "approve", "src/components/Button.tsx");
  const pr = t.gh.addPr(70, [
    file("src/components/Button.tsx", { patch: patch(10), blobSha: "blob-button" }),
  ]);
  const first = await t.run(70, { noLlm: true, botLogin: t.gh.botLogin });
  pr.pull.headSha = "rebased70";
  t.gh.earlierHeads.set(70, ["rebased70", "head70"]);
  return { ...t, pr, first };
}

describe("reusing a review when a rebase leaves the patch unchanged", () => {
  // Protects: a rebase that moves lines but not the change does not re-review; the steps,
  // verdict and note carry over, nothing is posted, and the bot approves the new head.
  it("carries completed steps to the new head without calling the reviewer", async () => {
    const t = await reviewThenRebase();
    t.pr.files = [file("src/components/Button.tsx", { patch: patch(42), blobSha: "blob-button" })];
    const reviewCalls = t.review.calls.length;
    const reviewsBefore = t.gh.commentReviews.length;

    const second = await t.run(70, { noLlm: true, botLogin: t.gh.botLogin });

    expect(second.decision.headSha).toBe("rebased70");
    expect(second.decision.carriedFrom).toBe("head70");
    expect(second.decision.steps[0]).toMatchObject({
      state: "completed",
      verdict: "approve",
      findingsCount: 1,
      maxSeverity: "low",
    });
    expect(second.decision.steps[0]?.note).toContain("unchanged since head70");
    expect(second.decision.gate.conclusion).toBe("success");
    expect(t.review.calls).toHaveLength(reviewCalls);
    expect(t.gh.commentReviews).toHaveLength(reviewsBefore);
    expect(t.gh.minimized).toEqual([]);
    expect(t.gh.createdReviews.map((r) => r.commitId)).toEqual(["head70", "rebased70"]);
    expect(t.gh.checkRuns.at(-1)?.headSha).toBe("rebased70");
  });

  // Protects: a patch that really changed is reviewed again.
  it("reviews again when the patch changed", async () => {
    const t = await reviewThenRebase();
    t.pr.files = [
      file("src/components/Button.tsx", { patch: `${patch(10)}\n+d`, blobSha: "blob-button-2" }),
    ];
    const second = await t.run(70, { noLlm: true, botLogin: t.gh.botLogin });
    expect(second.decision.carriedFrom).toBeUndefined();
    expect(t.review.calls).toHaveLength(2);
  });

  // Protects: a changed policy is never judged by a decision made under another one.
  it("reviews again when the policy changed", async () => {
    const t = await reviewThenRebase();
    t.gh.files.set("base:.review-policy.yaml", `${withApproval("")}\n# edited`);
    const second = await t.run(70, { noLlm: true, botLogin: t.gh.botLogin });
    expect(second.decision.carriedFrom).toBeUndefined();
    expect(t.review.calls).toHaveLength(2);
  });

  // Protects: a change that cannot be keyed completely (no patch) is never reused.
  it("reviews again when a file has no patch", async () => {
    const t = setup(withApproval(""), "low", "approve");
    const pr = t.gh.addPr(71, [file("assets/logo.png", { patch: undefined as never })]);
    delete (pr.files[0] as { patch?: string }).patch;
    await t.run(71, { noLlm: true, botLogin: t.gh.botLogin });
    pr.pull.headSha = "rebased71";
    t.gh.earlierHeads.set(71, ["head71"]);
    const second = await t.run(71, { noLlm: true, botLogin: t.gh.botLogin });
    expect(second.decision.carriedFrom).toBeUndefined();
    expect(second.decision.patchKey).toBeUndefined();
  });

  // Protects: only completed work is carried; a step that was unavailable runs again.
  it("runs steps that had not completed", async () => {
    const t = await reviewThenRebase();
    const rec = extractDecision(t.gh.checkRuns[0]?.summary) as Decision;
    const broken = {
      ...rec,
      steps: [{ ...(rec.steps[0] as Decision["steps"][number]), state: "unavailable" }],
    };
    t.gh.checkRuns[0] = {
      ...(t.gh.checkRuns[0] as (typeof t.gh.checkRuns)[number]),
      summary: renderSummary(broken as Decision),
    };
    t.pr.files = [file("src/components/Button.tsx", { patch: patch(10), blobSha: "blob-button" })];
    const second = await t.run(70, { noLlm: true, botLogin: t.gh.botLogin });
    expect(second.decision.carriedFrom).toBeUndefined();
    expect(t.review.calls).toHaveLength(2);
  });
});

const f = (diff: string | undefined, extra = {}) =>
  ({
    path: "a.ts",
    status: "modified",
    additions: 1,
    deletions: 1,
    changes: 2,
    blobSha: "blob-a",
    ...(diff === undefined ? {} : { patch: diff }),
    ...extra,
  }) as ChangedFile;

describe("patchKey", () => {
  // Protects: line shifts from a rebase keep the key; content, path or status changes alter it.
  it("ignores hunk header numbers but nothing else", () => {
    const a = patchKey([f("@@ -1,3 +1,4 @@ fn a\n x\n-y\n+z")], false);
    expect(patchKey([f("@@ -90,3 +95,4 @@ fn b\n x\n-y\n+z")], false)).toBe(a);
    expect(patchKey([f("@@ -1,3 +1,4 @@\n x\n-y\n+w")], false)).not.toBe(a);
    expect(patchKey([f("@@ -1,3 +1,4 @@\n x\n-y\n+z", { path: "b.ts" })], false)).not.toBe(a);
    expect(patchKey([f("@@ -1,3 +1,4 @@\n x\n-y\n+z", { status: "added" })], false)).not.toBe(a);
  });

  // Protects: the same hunk text applied in a different place (two functions with identical
  // context) never reuses a review; the head blob tells them apart.
  it("tells apart identical hunks applied to different code by the head blob", () => {
    const hunk = "@@ -10,3 +10,2 @@\n ctx\n-  authorize(user)\n ctx";
    const inPublic = patchKey([f(hunk, { blobSha: "blob-public-edited" })], false);
    const inAdmin = patchKey([f(hunk, { blobSha: "blob-admin-edited" })], false);
    expect(inPublic).not.toBe(inAdmin);
    expect(patchKey([f(hunk, { blobSha: undefined })], false)).toBeUndefined();
    expect(patchKey([f(hunk, { blobSha: undefined, status: "removed" })], false)).toBeDefined();
  });

  // Protects: file order from the API does not matter; a truncated list or missing patch disables reuse.
  it("is order independent and undefined when incomplete", () => {
    const x = f("@@ -1 +1 @@\n-a\n+b");
    const y = f("@@ -1 +1 @@\n-c\n+d", { path: "b.ts" });
    expect(patchKey([x, y], false)).toBe(patchKey([y, x], false));
    expect(patchKey([x, y], true)).toBeUndefined();
    expect(patchKey([x, f(undefined, { path: "bin" })], false)).toBeUndefined();
  });
});

/** A reviewer that records the check runs it sees when it is triggered, then acts as `inner`. */
function spy(inner: ReviewerAdapter, gh: FakeGitHub, seen: unknown[]) {
  const wrapped: ReviewerAdapter = {
    id: inner.id,
    capabilities: inner.capabilities,
    trigger: async (run, step) => {
      seen.push(structuredClone(gh.checkRuns));
      return inner.trigger(run, step);
    },
    observe: (run, step) => inner.observe(run, step),
  };
  return wrapped;
}

function withSpy() {
  const t = setup();
  const seen: unknown[] = [];
  const adapters = new Map<string, ReviewerAdapter>([
    ["self", spy(new SelfReviewer("self", t.review, 50_000), t.gh, seen)],
    [
      "coderabbit",
      spy(
        new CodeRabbitReviewer("coderabbit", {
          adapter: "coderabbit",
          trigger: "comment",
          label: "coderabbit-review",
          bot_login: "coderabbitai[bot]",
          budget: { max_per_head: 1, debounce_seconds: 0 },
        }),
        t.gh,
        seen,
      ),
    ],
  ]);
  return { ...t, seen, adapters };
}

describe("in-progress review-gate", () => {
  // Protects: the required check shows "in progress" while the reviewers run, and the final
  // decision updates that same check run instead of creating a second one.
  it("creates an in_progress review-gate before the reviewers run and updates it", async () => {
    const { gh, run, seen, adapters } = withSpy();
    gh.addPr(7, [file("apps/api/src/server.ts")]);
    const result = await run(7, { adapters });

    const before = seen[0] as { name: string; status: string; summary: string }[];
    expect(before).toHaveLength(1);
    expect(before[0]).toMatchObject({
      name: "review-gate",
      status: "in_progress",
      title: "Reviewing",
    });
    expect(before[0]?.summary).toContain("head7");
    expect(extractDecision(before[0]?.summary)).toBeNull();
    expect(gh.checkRuns).toHaveLength(1);
    expect(gh.checkRuns[0]?.id).toBe(result.checkRunId);
    expect(extractDecision(gh.checkRuns[0]?.summary)?.pr).toBe(7);
  });

  // Protects: a second deciding run on the same head (workflow_dispatch) reuses the
  // placeholder instead of creating another check run.
  it("a later deciding run reuses a placeholder left on the head", async () => {
    const { gh, run } = setup();
    gh.addPr(7, [file("apps/api/src/server.ts")]);
    const id = await gh.writeCheckRun(REPO, {
      headSha: "head7",
      name: "review-gate",
      status: "in_progress",
      title: "Reviewing",
      summary: "placeholder",
    });
    const result = await run(7);
    expect(result.checkRunId).toBe(id);
    expect(gh.checkRuns).toHaveLength(1);
    expect(extractDecision(gh.checkRuns[0]?.summary)?.pr).toBe(7);
  });

  // Protects: an existing check run for the head (a previous decision) is never replaced
  // by a placeholder while the run is deciding.
  it("does not create a placeholder when a check run already exists for the head", async () => {
    const { gh, run, seen, adapters } = withSpy();
    gh.addPr(7, [file("apps/api/src/server.ts")]);
    const first = await run(7, { adapters });
    seen.length = 0;
    const before = structuredClone(gh.checkRuns);
    await run(7, { adapters, fresh: true });
    // Fresh decision: the existing decision stayed in place until the final update.
    expect(gh.checkRuns).toHaveLength(1);
    expect(gh.checkRuns[0]?.id).toBe(first.checkRunId);
    for (const s of seen) expect(extractDecision((s as typeof before)[0]?.summary)).not.toBeNull();
  });

  // Protects: a dry run writes nothing, not even a placeholder.
  it("does not create a placeholder in a dry run", async () => {
    const { gh, run, seen, adapters } = withSpy();
    gh.addPr(7, [file("apps/api/src/server.ts")]);
    await run(7, { adapters, dryRun: true });
    for (const s of seen) expect(s).toEqual([]);
    expect(gh.checkRuns).toHaveLength(0);
  });

  // Protects: a run that fails after the placeholder must not leave the required check
  // "in progress" forever, and must not satisfy it (neutral/success).
  it("completes the placeholder as a failure and rethrows when the run throws", async () => {
    const { gh, run, adapters } = withSpy();
    gh.addPr(7, [file("apps/api/src/server.ts")]);
    // Reviewer errors are recorded as a failed step; this throws out of the run (in publish).
    gh.addLabels = async () => {
      throw new Error("boom: labels unreachable");
    };
    await expect(run(7, { adapters })).rejects.toThrow("boom: labels unreachable");
    expect(gh.checkRuns).toHaveLength(1);
    expect(gh.checkRuns[0]).toMatchObject({
      status: "completed",
      conclusion: "failure",
      title: "Failed",
    });
    expect(gh.checkRuns[0]?.summary).toContain("boom: labels unreachable");
    expect(gh.checkRuns[0]?.summary).toContain("Re-run the workflow");
  });

  // Protects: failing to complete the placeholder must not hide the original error.
  it("rethrows the original error when the placeholder cannot be completed", async () => {
    const { gh, run, adapters } = withSpy();
    gh.addPr(7, [file("apps/api/src/server.ts")]);
    gh.addLabels = async () => {
      throw new Error("original");
    };
    const write = gh.writeCheckRun.bind(gh);
    gh.writeCheckRun = async (r, w) => {
      if (w.status === "completed") throw new Error("api down");
      return write(r, w);
    };
    await expect(run(7, { adapters })).rejects.toThrow("original");
  });
});

describe("closing the gate of superseded heads", () => {
  // Protects: a pending gate is in_progress while it waits, so without this every commit a
  // push replaced keeps a review-gate that never finishes.
  it("completes an earlier head's pending gate as cancelled and keeps its decision", async () => {
    const { gh, run } = setup();
    const pr = gh.addPr(7, [file("apps/api/src/server.ts")]);
    await run(7);
    expect(gh.checkRuns[0]).toMatchObject({ headSha: "head7", status: "in_progress" });

    pr.pull.headSha = "head7b";
    gh.earlierHeads.set(7, ["head7"]);
    await run(7);

    const old = gh.checkRuns.find((c) => c.headSha === "head7");
    expect(old).toMatchObject({ status: "completed", conclusion: "cancelled" });
    expect(old?.title).toBe("Superseded by head7b (was: L3: Waiting for coderabbit)");
    // Kept, so a later head with the same change can still take over its reviews.
    expect(extractDecision(old?.summary)?.headSha).toBe("head7");
    expect(gh.statusWrites.filter((s) => s.sha === "head7").at(-1)?.state).toBe("error");
    expect(gh.checkRuns.find((c) => c.headSha === "head7b")?.status).toBe("in_progress");
  });

  // Protects: a gate that waits for a maintainer's approval is in progress too, so a push
  // closes it on the replaced commit instead of leaving it waiting forever.
  it("completes an earlier head's gate that waited for a maintainer as cancelled", async () => {
    const { gh, run } = setup();
    const pr = gh.addPr(7, [file(WORKFLOW)]);
    coderabbitDone(gh, 7);
    const first = await run(7);
    expect(first.decision.gate.awaitingMaintainer).toBe(true);
    expect(gh.checkRuns[0]).toMatchObject({ headSha: "head7", status: "in_progress" });

    pr.pull.headSha = "head7b";
    gh.earlierHeads.set(7, ["head7"]);
    await run(7);

    const old = gh.checkRuns.find((c) => c.headSha === "head7");
    expect(old).toMatchObject({ status: "completed", conclusion: "cancelled" });
    expect(old?.title).toBe(
      "Superseded by head7b (was: L4: Needs maintainer approval (rule release; L4 strategy))",
    );
  });

  // Protects: a run cancelled by the next push leaves its "Reviewing" placeholder open.
  it("completes a placeholder that a cancelled run left behind", async () => {
    const { gh, run } = setup();
    gh.addPr(7, [file("apps/api/src/server.ts")]);
    gh.checkRuns.push({
      id: 500,
      headSha: "old7",
      name: "review-gate",
      status: "in_progress",
      title: "Reviewing",
      summary: `review-orchestrator is deciding\n\n${placeholderMarker(7)}`,
    });
    gh.earlierHeads.set(7, ["old7"]);
    await run(7);
    expect(gh.checkRuns.find((c) => c.id === 500)).toMatchObject({
      status: "completed",
      conclusion: "cancelled",
      title: "Superseded by head7 (was: Reviewing)",
    });
  });

  // Protects: with stacked pull requests an earlier commit here can be another pull
  // request's head; its gate is that pull request's and stays open.
  it("leaves another pull request's gate on a shared commit alone", async () => {
    const { gh, run } = setup();
    const other = gh.addPr(8, [file("apps/api/src/server.ts")]);
    await run(8);
    const placeholder = {
      id: 503,
      headSha: "old7",
      name: "review-gate",
      status: "in_progress" as const,
      title: "Reviewing",
      summary: `review-orchestrator is deciding\n\n${placeholderMarker(8)}`,
    };
    gh.checkRuns.push(placeholder);
    gh.addPr(7, [file("apps/api/src/server.ts")]);
    gh.earlierHeads.set(7, [other.pull.headSha, "old7"]);
    await run(7);
    expect(gh.checkRuns.find((c) => c.headSha === "head8")?.status).toBe("in_progress");
    expect(gh.checkRuns.find((c) => c.id === 503)?.status).toBe("in_progress");
  });

  // Protects: a finished gate on an earlier head is a final result, not rewritten.
  it("leaves completed gates alone", async () => {
    const { gh, run } = setup();
    gh.addPr(7, [file("apps/api/src/server.ts")]);
    gh.checkRuns.push({
      id: 501,
      headSha: "old7",
      name: "review-gate",
      status: "completed",
      conclusion: "success",
      title: "L1: success",
      summary: "done",
    });
    gh.earlierHeads.set(7, ["old7"]);
    await run(7);
    expect(gh.checkRuns.find((c) => c.id === 501)).toMatchObject({
      conclusion: "success",
      title: "L1: success",
    });
  });

  // Protects: re-evaluation runs (reviews, comments) never touch other heads.
  it("does nothing in a re-evaluation run", async () => {
    const { gh, run } = setup();
    gh.addPr(7, [file("apps/api/src/server.ts")]);
    await run(7);
    gh.checkRuns.push({
      id: 502,
      headSha: "old7",
      name: "review-gate",
      status: "in_progress",
      title: "Reviewing",
      summary: "x",
    });
    gh.earlierHeads.set(7, ["old7"]);
    await run(7, { existingOnly: true });
    expect(gh.checkRuns.find((c) => c.id === 502)?.status).toBe("in_progress");
  });
});

const coderabbitApprove = (login: string) => ({
  userLogin: login,
  body: "@coderabbitai approve",
  createdAt: "2026-11-29T00:03:00Z",
});
const coderabbitRequests = (pr: { comments: { body: string }[] }) =>
  pr.comments.filter((c) => c.body.startsWith("@coderabbitai review"));

describe("CodeRabbit after a maintainer's `@coderabbitai approve`", () => {
  // Protects: once a maintainer has approved CodeRabbit, a follow-up push does not spend
  // another CodeRabbit review; the step completes and the gate can pass.
  it("does not ask CodeRabbit again on a later head", async () => {
    const { gh, run } = setup();
    const pr = gh.addPr(7, [file("apps/api/src/server.ts")]);
    await run(7);
    expect(coderabbitRequests(pr)).toHaveLength(1);
    pr.comments.push(coderabbitApprove("boss"));

    pr.pull.headSha = "head7b";
    const second = await run(7);
    expect(coderabbitRequests(pr)).toHaveLength(1);
    const step = second.decision.steps.find((s) => s.reviewer === "coderabbit");
    expect(step).toMatchObject({ state: "completed" });
    expect(step?.note).toContain("approved by @boss");
    expect(second.decision.gate.conclusion).toBe("success");
  });

  // Protects: a change request CodeRabbit already posted on the head is not dropped when
  // the step completes through the approval (block_on reads it).
  it("keeps a CodeRabbit change request already on the head", async () => {
    const { gh, run } = setup();
    const pr = gh.addPr(7, [file("apps/api/src/server.ts")]);
    await run(7);
    pr.comments.push(coderabbitApprove("boss"));
    pr.pull.headSha = "head7b";
    pr.reviews.push({
      id: 77,
      userLogin: "coderabbitai[bot]",
      state: "CHANGES_REQUESTED",
      commitId: "head7b",
      submittedAt: "2026-11-29T00:04:00Z",
    });
    pr.reviewComments[77] = 2;
    const second = await run(7);
    expect(second.decision.steps.find((s) => s.reviewer === "coderabbit")).toMatchObject({
      state: "completed",
      changesRequested: true,
      findingsCount: 2,
    });
  });

  // Protects: an approval while the request on this head is still open ends the wait.
  it("completes a step already waiting on this head", async () => {
    const { gh, run } = setup();
    const pr = gh.addPr(7, [file("apps/api/src/server.ts")]);
    await run(7);
    pr.comments.push(coderabbitApprove("boss"));
    const second = await run(7, { existingOnly: true });
    expect(second).toMatchObject({ decision: { gate: { conclusion: "success" } } });
  });

  // Protects: only a maintainer with write access can stop CodeRabbit for the pull request.
  it("ignores the command from someone who is not a maintainer, or has no write access", async () => {
    const { gh, run } = setup();
    const pr = gh.addPr(7, [file("apps/api/src/server.ts")]);
    await run(7);
    pr.comments.push(coderabbitApprove("alice"), coderabbitApprove("boss"));
    gh.permissions.set("boss", "read");
    pr.pull.headSha = "head7b";
    const second = await run(7);
    expect(coderabbitRequests(pr)).toHaveLength(2);
    expect(second.decision.gate.conclusion).toBe("pending");
  });
});

const POLICY_SHA = "abcdef1234567890abcdef1234567890abcdef12";
const policyChange = (approval: string, policySelfLevel = "L4\n    require_human: true") =>
  `${POLICY_YAML}approval:\n  bot: when_gate_passes\n${approval}`.replace(
    "rules:\n",
    `rules:\n  - name: policy-self\n    paths: [".review-policy.yaml"]\n    level: ${policySelfLevel}\n`,
  );
const POLICY_ON = "  bot_approves_policy_changes: true\n";
const openPolicyPr = (gh: FakeGitHub, n: number, author = "alice") => {
  const pr = gh.addPr(n, [file(".review-policy.yaml")], {
    headSha: POLICY_SHA,
    authorLogin: author,
  });
  pr.reviews.push({
    id: 900 + n,
    userLogin: "coderabbitai[bot]",
    state: "COMMENTED",
    commitId: POLICY_SHA,
    submittedAt: "2026-11-29T00:00:00Z",
  });
  return pr;
};
const policyReviewBy = (by: string, commitId = POLICY_SHA) => ({
  id: 600,
  userLogin: by,
  state: "APPROVED",
  commitId,
  submittedAt: "2026-11-29T00:10:00Z",
});

describe("approval.bot_approves_policy_changes", () => {
  it("defaults off", () => {
    expect(loadPolicy(POLICY_YAML, {}).policy.approval.bot_approves_policy_changes).toBe(false);
  });

  // Protects: the opt-in only carries a maintainer's approval of this head to branch
  // protection; the bot approves only after that approval, never before.
  it("bot-approves a policy change once a maintainer has approved the head, and not before", async () => {
    const { gh, run } = setup(policyChange(`  human: [review]\n${POLICY_ON}`));
    const pr = openPolicyPr(gh, 90);
    const waiting = await run(90, { noLlm: true, botLogin: gh.botLogin });
    expect(waiting.decision.gate.humanApproved).toBe(false);
    expect(gh.createdReviews).toHaveLength(0);

    pr.reviews.push(policyReviewBy("boss"));
    const approved = await run(90, { noLlm: true, botLogin: gh.botLogin });
    expect(approved.decision.gate).toMatchObject({ conclusion: "success", humanApproved: true });
    expect(gh.createdReviews).toHaveLength(1);
    expect(gh.createdReviews[0]?.commitId).toBe(POLICY_SHA);
  });

  // Protects: without the opt-in nothing changes: a maintainer-approved policy change is still
  // left to the human.
  it("keeps the old behaviour when off", async () => {
    const { gh, run } = setup(policyChange("  human: [review]\n"));
    const pr = openPolicyPr(gh, 91);
    pr.reviews.push(policyReviewBy("boss"));
    const r = await run(91, { noLlm: true, botLogin: gh.botLogin });
    expect(r.decision.gate.conclusion).toBe("success");
    expect(gh.createdReviews).toHaveLength(0);
  });

  // Protects: the sole maintainer's own comment (approval.self: always) is the approval the bot
  // carries; nobody else's comment and no stale approval opens that path.
  it("counts only the author-maintainer's comment on the head, under approval.self: always", async () => {
    const { gh, run } = setup(
      policyChange(`  human: [review, comment]\n  self: always\n${POLICY_ON}`),
    );
    const pr = openPolicyPr(gh, 92, "boss");
    gh.permissions.set("mallory", "write");
    pr.comments.push({
      userLogin: "mallory",
      body: `/review-orchestrator approve ${POLICY_SHA.slice(0, 7)}`,
      createdAt: "t1",
    });
    pr.comments.push({
      userLogin: "boss",
      body: "/review-orchestrator approve 1234567",
      createdAt: "t2",
    });
    await run(92, { noLlm: true, botLogin: gh.botLogin });
    expect(gh.createdReviews).toHaveLength(0);

    pr.comments.push({
      userLogin: "boss",
      body: `/review-orchestrator approve ${POLICY_SHA.slice(0, 7)}`,
      createdAt: "t3",
    });
    const r = await run(92, { noLlm: true, botLogin: gh.botLogin });
    expect(r.decision.gate.approvals).toEqual([
      expect.objectContaining({ by: "boss", method: "comment" }),
    ]);
    expect(gh.createdReviews).toHaveLength(1);
  });

  // Protects: another maintainer's comment never approves a policy change, so it never lets
  // the bot approve one either.
  it("ignores another maintainer's comment on a policy change", async () => {
    const yaml = policyChange(`  human: [review, comment]\n  self: always\n${POLICY_ON}`).replace(
      'maintainers: ["@boss"]',
      'maintainers: ["@boss", "@carol"]',
    );
    const { gh, run } = setup(yaml);
    const pr = openPolicyPr(gh, 93, "boss");
    pr.comments.push({
      userLogin: "carol",
      body: `/review-orchestrator approve ${POLICY_SHA.slice(0, 7)}`,
      createdAt: "t1",
    });
    const r = await run(93, { noLlm: true, botLogin: gh.botLogin });
    expect(r.decision.gate.humanApproved).toBe(false);
    expect(gh.createdReviews).toHaveLength(0);
  });

  // Protects: a policy change that the policy lets through without a maintainer is still not
  // bot-approved: the opt-in needs a maintainer's approval, not only a passing gate.
  it("does not bot-approve a policy change that needs no maintainer", async () => {
    const { gh, run } = setup(
      policyChange(`  human: [review]\n  bot_approves_require_human: true\n${POLICY_ON}`, "L1"),
    );
    openPolicyPr(gh, 94);
    const r = await run(94, { noLlm: true, botLogin: gh.botLogin });
    expect(r.decision.gate.conclusion).toBe("success");
    expect(gh.createdReviews).toHaveLength(0);
  });

  // Protects: an approval of an older commit does not carry to a new head.
  it("does not bot-approve on an approval of an older commit", async () => {
    const { gh, run } = setup(policyChange(`  human: [review]\n${POLICY_ON}`));
    const pr = openPolicyPr(gh, 95);
    pr.reviews.push(policyReviewBy("boss", "0123456789"));
    await run(95, { noLlm: true, botLogin: gh.botLogin });
    expect(gh.createdReviews).toHaveLength(0);
  });

  it("is rejected without approval.bot: when_gate_passes", () => {
    expect(() =>
      loadPolicy(`${POLICY_YAML}approval:\n  bot_approves_policy_changes: true\n`, {}),
    ).toThrow("approval.bot_approves_policy_changes");
  });
});

const crRequests = (pr: { comments: { body: string }[] }) =>
  pr.comments.filter((c) => c.body.startsWith("@coderabbitai review"));
const crReviewOf = (id: number, commitId: string, state: string, minute: number) => ({
  id,
  userLogin: "coderabbitai[bot]",
  state,
  commitId,
  submittedAt: `2026-11-29T00:0${minute}:00Z`,
  body: "",
});
const crApproveAt = (minute: number) => ({
  userLogin: "boss",
  body: "@coderabbitai approve",
  createdAt: `2026-11-29T00:0${minute}:00Z`,
});

describe("CodeRabbit is requested once per pull request", () => {
  const BLOCKING = POLICY_YAML.replace(
    "L3: { type: review, reviewers: [coderabbit], fallback: self }",
    "L3: { type: review, reviewers: [coderabbit], fallback: self, block_on: {} }",
  ).concat("approval:\n  human: [review]\n");

  const open = async () => {
    const s = setup(BLOCKING);
    const pr = s.gh.addPr(40, [file("apps/api/src/server.ts")]);
    const run = () => s.run(40, { botLogin: s.gh.botLogin });
    await run();
    const push = () => {
      pr.pull.headSha = "head40b";
      return run();
    };
    return { gh: s.gh, pr, run, push };
  };

  // Protects: pushing a fix does not request another review; the change request still holds
  // the gate, the comment says how to clear it without mentioning CodeRabbit, and a
  // maintainer's later approve command clears it.
  it("carries a change request to later heads until a maintainer approves CodeRabbit", async () => {
    const { gh, pr, run, push } = await open();
    pr.reviews.push(crReviewOf(77, "head40", "CHANGES_REQUESTED", 5));
    pr.reviewComments[77] = 3;
    await run();

    const held = await push();
    expect(crRequests(pr)).toHaveLength(1);
    expect(held.decision.steps[0]).toMatchObject({
      state: "completed",
      changesRequested: true,
      reviewedHead: "head40",
      findingsCount: 3,
    });
    expect(held.decision.gate.conclusion).toBe("action_required");
    expect(gh.checkRuns.at(-1)?.summary).toContain("review of `head40`, not requested again");
    const guidance = pr.comments.find((c) => c.body.includes("approval-needed"))?.body ?? "";
    expect(guidance).toContain("<code>&#64;coderabbitai approve</code>");
    expect(guidance).not.toContain("@coderabbitai");

    pr.comments.push(crApproveAt(9));
    const cleared = await run();
    expect(cleared.decision.steps[0]).toMatchObject({ changesRequested: false });
    expect(cleared.decision.steps[0]?.findingsCount).toBeUndefined();
    expect(cleared.decision.gate.conclusion).toBe("success");
    expect(crRequests(pr)).toHaveLength(1);
  });

  // Protects: an approval answers only what CodeRabbit had said before it.
  it("does not clear a change request newer than the approval", async () => {
    const { pr, push } = await open();
    pr.comments.push(crApproveAt(3));
    pr.reviews.push(crReviewOf(77, "head40", "CHANGES_REQUESTED", 5));
    const r = await push();
    expect(r.decision.steps[0]).toMatchObject({ changesRequested: true });
    expect(r.decision.gate.conclusion).toBe("action_required");
  });

  // Protects: the check run does not say "approved" about a change request that came after
  // the approval and holds the gate.
  it("drops the approval note when a newer change request arrives", async () => {
    const { pr, run } = await open();
    pr.comments.push(crApproveAt(3));
    expect((await run()).decision.steps[0]?.note).toContain("approved by @boss");
    pr.reviews.push(crReviewOf(77, "head40", "CHANGES_REQUESTED", 5));
    const held = await run();
    expect(held.decision.gate.conclusion).toBe("action_required");
    expect(held.decision.steps[0]?.note).toBeUndefined();
  });

  // Protects: a clean first review is the result for later heads, and a newer review on the
  // current head replaces it.
  it("carries a clean review to a later head, until CodeRabbit reviews again", async () => {
    const { pr, run, push } = await open();
    pr.reviews.push(crReviewOf(77, "head40", "COMMENTED", 5));
    await run();
    const later = await push();
    expect(crRequests(pr)).toHaveLength(1);
    expect(later.decision.steps[0]).toMatchObject({ state: "completed", reviewedHead: "head40" });
    expect(later.decision.gate.conclusion).toBe("success");

    pr.reviews.push(crReviewOf(78, "head40b", "CHANGES_REQUESTED", 7));
    const again = await run();
    expect(again.decision.steps[0]?.reviewedHead).toBeUndefined();
    expect(again.decision.gate.conclusion).toBe("action_required");
  });

  // Protects: a CodeRabbit reply in a thread is not a review of the new head, so it neither
  // completes a waiting step nor clears a change request.
  it("ignores thread replies", async () => {
    const reply = (pr: ReturnType<FakeGitHub["addPr"]>, commitId: string) => {
      pr.reviews.push(crReviewOf(80, commitId, "COMMENTED", 8));
      pr.lineComments.push({ id: 800, nodeId: "RC_800", reviewId: 80, inReplyToId: 1 });
    };
    const waiting = await open();
    reply(waiting.pr, "head40");
    const still = await waiting.run();
    expect(still.decision.steps[0]?.state).toBe("triggered");
    expect(still.decision.gate.conclusion).toBe("pending");

    const carried = await open();
    carried.pr.reviews.push(crReviewOf(77, "head40", "CHANGES_REQUESTED", 5));
    await carried.run();
    await carried.push();
    reply(carried.pr, "head40b");
    const held = await carried.run();
    expect(held.decision.steps[0]).toMatchObject({
      changesRequested: true,
      reviewedHead: "head40",
    });
    expect(held.decision.gate.conclusion).toBe("action_required");
  });

  // Protects: until CodeRabbit has reviewed once, a new head still gets a request.
  it("requests again when no review has arrived yet", async () => {
    const { pr, push } = await open();
    await push();
    expect(crRequests(pr)).toHaveLength(2);
  });
});
