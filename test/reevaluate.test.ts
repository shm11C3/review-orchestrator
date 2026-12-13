import { describe, expect, it } from "vitest";
import { CodeRabbitReviewer } from "../src/adapters/coderabbit.js";
import { SelfReviewer } from "../src/adapters/self.js";
import type { ReviewerAdapter } from "../src/adapters/types.js";
import { handlePullRequest } from "../src/engine/handle.js";
import { NEEDS_CREDENTIALED_RUN } from "../src/engine/progress.js";
import { FakeGitHub, FakeLlm, file, REPO } from "./fakes.js";
import { POLICY_YAML } from "./policy-fixture.js";

const NOW = () => new Date("2026-11-29T00:00:00Z");

const coderabbit = () =>
  new CodeRabbitReviewer("coderabbit", {
    adapter: "coderabbit",
    trigger: "comment",
    label: "coderabbit-review",
    bot_login: "coderabbitai[bot]",
    budget: { max_per_head: 1, debounce_seconds: 0 },
  });

function world(policy = POLICY_YAML) {
  const gh = new FakeGitHub();
  gh.files.set("base:.review-policy.yaml", policy);
  const triage = new FakeLlm({
    triage: {
      proposed_level: "L4",
      reasons: ["risky"],
      confidence: 0.9,
      requires_maintainer: false,
    },
  });
  const review = new FakeLlm({
    review: { summary: "ok", verdict: "approve", verdict_reason: "fine", findings: [] },
  });
  const withCredentials = new Map<string, ReviewerAdapter>([
    ["self", new SelfReviewer("self", review, 50_000)],
    ["coderabbit", coderabbit()],
  ]);
  // What the re-evaluation job has: no Claude credential, so no LLM reviewer.
  const withoutCredentials = new Map<string, ReviewerAdapter>([["coderabbit", coderabbit()]]);
  const base = { gh, repo: REPO, env: {}, now: NOW, sleep: async () => {} };
  return {
    gh,
    decide: (number: number, extra = {}) =>
      handlePullRequest({
        ...base,
        number,
        llmFactory: () => triage,
        adapters: withCredentials,
        ...extra,
      }),
    reevaluate: (number: number, extra = {}) =>
      handlePullRequest({
        ...base,
        number,
        existingOnly: true,
        llmFactory: () => {
          throw new Error("a re-evaluation run must not call an LLM");
        },
        adapters: withoutCredentials,
        ...extra,
      }),
  };
}

const writes = (gh: FakeGitHub) => ({
  checks: gh.checkRuns.length,
  labels: gh.prs.get(1)?.pull.labels.length ?? 0,
  comments: gh.prs.get(1)?.comments.length ?? 0,
});

const WORKFLOW = [file(".github/workflows/ci.yml")];

describe("existingOnly (re-evaluation without credentials)", () => {
  // Protects: a comment arriving while the pull request run is still deciding must not
  // publish a decision of its own (the L4 pull request gated as L2 success).
  it("does nothing when no decision is recorded for the head", async () => {
    const { gh, reevaluate } = world();
    gh.addPr(1, WORKFLOW);
    const r = await reevaluate(1);
    expect(r).toEqual({ skipped: "no decision for head1 yet; the pull request run decides it" });
    expect(writes(gh)).toEqual({ checks: 0, labels: 0, comments: 0 });
  });

  // Protects: a decision recorded for an earlier head is not carried over by a
  // re-evaluation run; only the pull request run may do that.
  it("does not carry over a decision from an earlier head", async () => {
    const { gh, decide, reevaluate } = world();
    const pr = gh.addPr(1, WORKFLOW);
    await decide(1);
    const checks = gh.checkRuns.length;
    pr.pull.headSha = "head1b";
    const r = await reevaluate(1);
    expect("skipped" in r).toBe(true);
    expect(gh.checkRuns).toHaveLength(checks);
  });

  // Protects: approvals and external reviews are still folded into the recorded decision,
  // with the triage result kept and no reviewer called unavailable.
  it("advances the recorded decision when a maintainer approves", async () => {
    const { gh, decide, reevaluate } = world();
    const pr = gh.addPr(1, WORKFLOW);
    pr.reviews.push({
      id: 1,
      userLogin: "coderabbitai[bot]",
      state: "COMMENTED",
      commitId: "head1",
      submittedAt: "2026-11-29T00:00:00Z",
    });
    const first = await decide(1);
    if ("skipped" in first) throw new Error("unreachable");
    expect(first.decision.gate.conclusion).toBe("action_required");

    pr.reviews.push({
      id: 2,
      userLogin: "boss",
      state: "APPROVED",
      commitId: "head1",
      submittedAt: "2026-11-29T01:00:00Z",
    });
    const r = await reevaluate(1);
    if ("skipped" in r) throw new Error(r.skipped);
    expect(r.reused).toBe(true);
    expect(r.decision.gate.conclusion).toBe("success");
    expect(r.decision.triage).toEqual(first.decision.triage);
    expect(r.decision.resolution.finalLevel).toBe(first.decision.resolution.finalLevel);
    expect(r.decision.steps.some((s) => s.state === "unavailable")).toBe(false);
  });

  // Protects: a step for an LLM reviewer that has not run is left for the run with
  // credentials: not marked unavailable, and its fallback is not started.
  it("does not mark an LLM reviewer unavailable or start its fallback", async () => {
    const policy = POLICY_YAML.replace(
      "L4: { type: review, reviewers: [coderabbit], fallback: self, require_human: true }",
      "L4: { type: review, reviewers: [self], fallback: coderabbit, require_human: true }",
    );
    const { gh, decide, reevaluate } = world(policy);
    const pr = gh.addPr(1, [file("apps/api/src/server.ts")]);
    pr.pull.draft = true; // recorded, but its reviewers have not started
    const first = await decide(1);
    if ("skipped" in first) throw new Error("unreachable");
    expect(first.decision.steps.map((s) => s.state)).toEqual(["planned", "planned"]);
    pr.pull.draft = false;

    const r = await reevaluate(1);
    if ("skipped" in r) throw new Error(r.skipped);
    const byName = Object.fromEntries(r.decision.steps.map((s) => [s.reviewer, s.state]));
    expect(byName["self"]).toBe("planned");
    expect(byName["coderabbit"]).toBe("planned");
    expect(r.decision.gate.conclusion).not.toBe("success");
    // No run with credentials may come on its own, so the step says how to get one.
    const self = r.decision.steps.find((s) => s.reviewer === "self");
    expect(self?.note).toBe(NEEDS_CREDENTIALED_RUN);
  });

  // Protects: the step left for a run with credentials is run by the next such run (a push
  // or workflow_dispatch), and the waiting note goes away.
  it("lets the next run with credentials start the step it left", async () => {
    const policy = POLICY_YAML.replace(
      "L4: { type: review, reviewers: [coderabbit], fallback: self, require_human: true }",
      "L4: { type: review, reviewers: [self], fallback: coderabbit, require_human: true }",
    );
    const { gh, decide, reevaluate } = world(policy);
    const pr = gh.addPr(1, [file("apps/api/src/server.ts")]);
    pr.pull.draft = true;
    await decide(1);
    pr.pull.draft = false;
    await reevaluate(1);

    const r = await decide(1);
    const self = r.decision.steps.find((s) => s.reviewer === "self");
    expect(self?.state).toBe("completed");
    expect(self?.note).toBeUndefined();
    const fallback = r.decision.steps.find((s) => s.reviewer === "coderabbit");
    expect(fallback?.state).not.toBe("triggered");
  });

  // Protects: a decision made under another policy is not advanced; the pull request run
  // decides it again.
  it("skips when the policy changed since the decision", async () => {
    const { gh, decide, reevaluate } = world();
    gh.addPr(1, WORKFLOW);
    await decide(1);
    gh.files.set("base:.review-policy.yaml", POLICY_YAML.replace("max_steps: 1", "max_steps: 2"));
    const before = writes(gh);
    const r = await reevaluate(1);
    expect(r).toEqual({
      skipped: "the policy changed since the decision; the pull request run decides it again",
    });
    expect(writes(gh)).toEqual(before);
  });
});

describe("in-progress placeholder and re-evaluation", () => {
  // Protects: a re-evaluation run that sees only another run's placeholder skips instead
  // of deciding, and leaves the placeholder as it is.
  it("skips when the head has only a placeholder", async () => {
    const { gh, reevaluate } = world();
    gh.addPr(1, WORKFLOW);
    await gh.writeCheckRun(REPO, {
      headSha: "head1",
      name: "review-gate",
      status: "in_progress",
      title: "Reviewing",
      summary: "placeholder",
    });
    const before = structuredClone(gh.checkRuns);
    const r = await reevaluate(1);
    expect(r).toEqual({ skipped: "no decision for head1 yet; the pull request run decides it" });
    expect(gh.checkRuns).toEqual(before);
  });

  // Protects: a re-evaluation run never creates the placeholder (it does not decide).
  it("does not create a placeholder", async () => {
    const { gh, reevaluate } = world();
    gh.addPr(1, WORKFLOW);
    await reevaluate(1);
    expect(gh.checkRuns).toHaveLength(0);
  });
});
