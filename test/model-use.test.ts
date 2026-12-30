import { describe, expect, it } from "vitest";
import { SelfReviewer } from "../src/adapters/self.js";
import type { ReviewerAdapter } from "../src/adapters/types.js";
import type { CommitInfo } from "../src/core/types.js";
import { handlePullRequest } from "../src/engine/handle.js";
import { botApprovalExclusion } from "../src/engine/publish.js";
import { loadPolicy } from "../src/policy/load.js";
import { FakeGitHub, FakeLlm, file, REPO } from "./fakes.js";
import { POLICY_YAML } from "./policy-fixture.js";

const YAML = `${POLICY_YAML}
model_use:
  authors: [Owner]
  commit_authors: [claude]
`;

/** One pull request, by `author` with commits by `committers` (null: no GitHub account). */
function setup(
  author: string,
  committers: (string | null)[],
  { path = "docs/guide.md", yaml = YAML } = {},
) {
  const gh = new FakeGitHub();
  gh.files.set("base:.review-policy.yaml", yaml);
  const pr = gh.addPr(1, [file(path)]);
  pr.pull.authorLogin = author;
  const list = (): CommitInfo[] =>
    committers.map((authorLogin, i) => ({
      sha: i === committers.length - 1 ? pr.pull.headSha : `c${i}`,
      authorLogin,
      verified: false,
      message: "m",
    }));
  gh.commits.set(1, list());
  const llm = new FakeLlm({
    triage: { proposed_level: "L0", reasons: ["x"], confidence: 0.9, requires_maintainer: false },
    review: { summary: "ok", verdict: "approve", verdict_reason: "fine", findings: [] },
  });
  const adapters = new Map<string, ReviewerAdapter>([["self", new SelfReviewer("self", llm, 5e4)]]);
  const run = async () => {
    const r = await handlePullRequest({
      gh,
      repo: REPO,
      number: 1,
      env: {},
      adapters,
      llmFactory: () => llm,
    });
    return r.decision;
  };
  const approve = () =>
    pr.reviews.push({
      id: 900,
      userLogin: "boss",
      state: "APPROVED",
      commitId: pr.pull.headSha,
      submittedAt: new Date().toISOString(),
    });
  return { gh, pr, llm, run, approve, policy: loadPolicy(yaml, {}).policy };
}

describe("model_use", () => {
  // Protects: the owner's own work, including what their coding agent committed, is judged
  // and reviewed as without the setting.
  it("uses the models for a listed author with listed commits", async () => {
    const t = setup("owner", ["owner", "claude"]);
    const d = await t.run();
    expect(d.modelsWithheld).toBeUndefined();
    expect(t.llm.calls).toHaveLength(1);
    expect(d.gate.conclusion).toBe("success");
  });

  // Protects: someone else's contribution never spends the owner's plan, and never passes
  // without a maintainer, even at a level without a review.
  it("asks no model for another author and waits for a maintainer at every level", async () => {
    const t = setup("stranger", ["stranger"]);
    const d = await t.run();
    expect(t.llm.calls).toHaveLength(0);
    expect(d.strategyLevel).toBe("L0");
    expect(d.gate).toMatchObject({
      conclusion: "action_required",
      awaitingMaintainer: true,
      headline: "Needs maintainer approval (not reviewed by a model)",
    });
    expect(t.pr.comments.at(-1)?.body).toContain("its author is not listed in model_use");
    expect(botApprovalExclusion(d, t.policy)).toBe("needs a maintainer");

    t.approve();
    expect((await t.run()).gate.conclusion).toBe("success");
    expect(t.llm.calls).toHaveLength(0);
  });

  // Protects: the model reviewer is left out without counting as an outage, which would
  // spend a fallback and could block the gate for good in a cascade.
  it("skips the model reviewer, and an approval clears the gate", async () => {
    const t = setup("stranger", ["stranger"], { path: "src/a.ts" });
    const d = await t.run();
    expect(d.steps.find((s) => s.reviewer === "self")?.state).toBe("skipped");
    expect(d.steps.some((s) => s.state === "unavailable")).toBe(false);
    t.approve();
    expect((await t.run()).gate.conclusion).toBe("success");
    expect(t.llm.calls).toHaveLength(0);
  });

  // Protects: work of others does not get in through the owner's pull request, and what
  // cannot be checked is treated as work of others.
  it.each([
    ["another person's commit", ["stranger", "owner"], "commits"],
    ["a commit without an account", [null, "owner"], "commits"],
    ["no list of commits", [], "unknown"],
  ])("withholds the models with %s", async (_name, committers, reason) => {
    const t = setup("owner", committers);
    expect((await t.run()).modelsWithheld).toEqual({ reason });
    expect(t.llm.calls).toHaveLength(0);
  });

  // Protects: a review done for the owner's commits is not carried to a head that someone
  // else rebased.
  it("checks the commits again on a head with the same change", async () => {
    const t = setup("owner", ["owner"], { path: "test/a.test.ts" });
    await t.run();
    const calls = t.llm.calls.length;
    t.gh.earlierHeads.set(1, [t.pr.pull.headSha]);
    t.pr.pull.headSha = "head2";
    t.gh.commits.set(1, [{ sha: "head2", authorLogin: "stranger", verified: false, message: "" }]);
    const d = await t.run();
    expect(d.carriedFrom).toBeUndefined();
    expect(d.gate.awaitingMaintainer).toBe(true);
    expect(t.llm.calls).toHaveLength(calls);
  });

  it("does not list commits when it is not set", async () => {
    const t = setup("stranger", ["stranger"], { yaml: POLICY_YAML });
    await t.run();
    expect(t.gh.commitCalls).toBe(0);
    expect(t.llm.calls).toHaveLength(1);
  });

  it("needs a maintainer to be configured", () => {
    const none = `version: 1
strategies: { L0: { type: skip }, L1: { type: skip }, L2: { type: skip }, L3: { type: skip }, L4: { type: skip } }
model_use: { authors: [owner] }
`;
    expect(() => loadPolicy(none, {})).toThrow(/adapter: human/);
  });
});
