import { describe, expect, it } from "vitest";
import { CodeRabbitReviewer } from "../src/adapters/coderabbit.js";
import { SelfReviewer } from "../src/adapters/self.js";
import type { ReviewerAdapter } from "../src/adapters/types.js";
import { reportPolicyError } from "../src/engine/report-error.js";
import { NoPolicyError, handlePullRequest } from "../src/engine/handle.js";
import { FakeGitHub, FakeLlm, file, REPO } from "./fakes.js";
import { POLICY_YAML } from "./policy-fixture.js";

const NOW = () => new Date("2026-11-29T00:00:00Z");
const WORKFLOW = [file(".github/workflows/ci.yml")];

const coderabbit = () =>
  new CodeRabbitReviewer("coderabbit", {
    adapter: "coderabbit",
    trigger: "comment",
    label: "coderabbit-review",
    bot_login: "coderabbitai[bot]",
    budget: { max_per_head: 1, debounce_seconds: 0 },
  });

function world(policy = POLICY_YAML, level: "L0" | "L4" = "L4") {
  const gh = new FakeGitHub();
  gh.files.set("base:.review-policy.yaml", policy);
  const triage = new FakeLlm({
    triage: {
      proposed_level: level,
      reasons: ["risky"],
      confidence: 0.9,
      requires_maintainer: false,
    },
  });
  const review = new FakeLlm({
    review: { summary: "ok", verdict: "approve", verdict_reason: "fine", findings: [] },
  });
  const adapters = new Map<string, ReviewerAdapter>([
    ["self", new SelfReviewer("self", review, 50_000)],
    ["coderabbit", coderabbit()],
  ]);
  const logs: string[] = [];
  const run = (extra = {}) =>
    handlePullRequest({
      gh,
      repo: REPO,
      env: {},
      now: NOW,
      sleep: async () => {},
      number: 1,
      llmFactory: () => triage,
      adapters,
      log: (m) => void logs.push(m),
      ...extra,
    });
  return { gh, run, logs, adapters };
}

const coderabbitReview = (id: number, userLogin: string, state: string) => ({
  id,
  userLogin,
  state,
  commitId: "head1",
  submittedAt: "2026-11-29T00:00:00Z",
});

describe("review-gate commit status", () => {
  // Protects: a deciding run publishes `pending` first and then the state of the gate it
  // wrote, on the head sha, so a branch rule sees the gate whichever check suite the check
  // run was filed in. A gate that only waits for a maintainer's approval is waiting, not
  // failed: the status stays pending, says so (and is told apart from a stalled run's
  // "Reviewing"), and the check run stays in progress.
  it("sets pending at the start and keeps it pending while a maintainer approval is missing", async () => {
    const { gh, run } = world();
    const pr = gh.addPr(1, WORKFLOW);
    pr.reviews.push(coderabbitReview(1, "coderabbitai[bot]", "COMMENTED"));
    const r = await run();
    if ("skipped" in r) throw new Error("skipped");
    expect(r.decision.gate.conclusion).toBe("action_required");
    expect(r.decision.gate.awaitingMaintainer).toBe(true);
    expect(gh.statusWrites.map((s) => [s.sha, s.context, s.state])).toEqual([
      ["head1", "review-gate", "pending"],
      ["head1", "review-gate", "pending"],
    ]);
    expect(gh.statusWrites[0]?.description).toBe("Reviewing");
    // Says what a maintainer must clear and why, the same line as the check run's title.
    expect(gh.statusOf("head1", "review-gate")?.description).toBe(
      "Needs maintainer approval (rule release; L4 strategy)",
    );
    expect(gh.checkRuns.at(-1)).toMatchObject({
      status: "in_progress",
      title: "L4: Needs maintainer approval (rule release; L4 strategy)",
    });
    expect(gh.checkRuns.at(-1)).not.toHaveProperty("conclusion");
  });

  // Protects: a passing gate is `success`, matching the successful check run.
  it("sets success when the gate passes", async () => {
    const { gh, run } = world(POLICY_YAML, "L0");
    gh.addPr(1, [file("README.md")]);
    const r = await run();
    if ("skipped" in r) throw new Error("skipped");
    expect(r.decision.gate.conclusion).toBe("success");
    expect(gh.statusOf("head1", "review-gate")).toMatchObject({ state: "success" });
  });

  // Protects: in shadow mode the check is neutral, which never blocks, so the status must
  // be success (not failure) and say that it is not enforced.
  it("sets success with a shadow note in shadow mode", async () => {
    const { gh, run } = world(POLICY_YAML.replace("mode: enforce", "mode: shadow"));
    gh.addPr(1, WORKFLOW);
    const r = await run();
    if ("skipped" in r) throw new Error("skipped");
    expect(gh.checkRuns.at(-1)).toMatchObject({ conclusion: "neutral" });
    expect(gh.statusOf("head1", "review-gate")).toMatchObject({
      state: "success",
      description:
        "Not enforced (shadow mode): Waiting for coderabbit, then maintainer approval (rule release; L4 strategy)",
    });
  });

  // Protects: a re-evaluation that changes the gate (a maintainer approval) updates the
  // status together with the check run, so the two never disagree.
  it("updates the status when a re-evaluation approves the gate", async () => {
    const { gh, run } = world();
    const pr = gh.addPr(1, WORKFLOW);
    pr.reviews.push(coderabbitReview(1, "coderabbitai[bot]", "COMMENTED"));
    await run();
    expect(gh.statusOf("head1", "review-gate")?.state).toBe("pending");
    pr.reviews.push(coderabbitReview(2, "boss", "APPROVED"));
    const r = await run({
      existingOnly: true,
      llmFactory: () => {
        throw new Error("a re-evaluation run must not call an LLM");
      },
    });
    if ("skipped" in r) throw new Error("skipped");
    expect(r.decision.gate.conclusion).toBe("success");
    expect(gh.statusOf("head1", "review-gate")?.state).toBe("success");
    expect(gh.checkRuns.at(-1)).toMatchObject({ status: "completed", conclusion: "success" });
  });

  // Protects: a run that throws after the placeholder leaves `error`, never a pending or
  // passing status that would hold or satisfy the required check wrongly.
  it("sets error when the run throws after the placeholder", async () => {
    const { gh, run } = world();
    gh.addPr(1, WORKFLOW);
    // Publishing fails after the placeholder was written (labels are written before the check).
    gh.addLabels = async () => {
      throw new Error("boom");
    };
    await expect(run()).rejects.toThrow("boom");
    expect(gh.checkRuns.at(-1)).toMatchObject({ conclusion: "failure" });
    expect(gh.statusWrites.map((s) => s.state)).toEqual(["pending", "error"]);
  });

  // Protects: a broken policy is visible as an error status as well as the check run.
  it("sets error for a policy error", async () => {
    const { gh } = world();
    gh.addPr(1, WORKFLOW);
    await reportPolicyError(gh, REPO, 1, new NoPolicyError(".review-policy.yaml", "base1"));
    expect(gh.statusOf("head1", "review-gate")).toMatchObject({ state: "error" });
  });

  // Protects: a token without `statuses: write` does not fail the run, the check run is
  // still written, and the problem is logged once with how to fix it.
  it("does not fail the run when the status cannot be set, and logs once", async () => {
    const { gh, run, logs } = world();
    const pr = gh.addPr(1, WORKFLOW);
    pr.reviews.push(coderabbitReview(1, "coderabbitai[bot]", "COMMENTED"));
    gh.statusError = new Error("Resource not accessible by integration");
    const r = await run();
    if ("skipped" in r) throw new Error("skipped");
    expect(gh.checkRuns.at(-1)).toMatchObject({ status: "in_progress" });
    const warnings = logs.filter((l) => l.includes("review-gate commit status"));
    expect(warnings).toEqual([
      "could not set the review-gate commit status: Resource not accessible by integration; grant statuses: write so branch rules can see the gate",
    ]);
  });

  // Protects: a dry run writes nothing to GitHub, statuses included.
  it("sets no status in a dry run", async () => {
    const { gh, run } = world();
    gh.addPr(1, WORKFLOW);
    await run({ dryRun: true });
    expect(gh.statusWrites).toEqual([]);
    expect(gh.checkRuns).toEqual([]);
  });

  // Protects: the description is short and built from the gate, never from model output
  // (a finding's text or an error message could carry anything).
  it("keeps the description short and free of model text", async () => {
    const { gh, run } = world();
    const pr = gh.addPr(1, WORKFLOW);
    pr.reviews.push(coderabbitReview(1, "coderabbitai[bot]", "COMMENTED"));
    const r = await run();
    if ("skipped" in r) throw new Error("skipped");
    for (const s of gh.statusWrites) {
      expect(s.description.length).toBeLessThanOrEqual(140);
      expect(s.description).not.toContain("fine");
      expect(s.description).not.toContain("boom");
    }
  });
});
