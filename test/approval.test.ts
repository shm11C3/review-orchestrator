import { describe, expect, it } from "vitest";
import { evaluateHumanApproval } from "../src/adapters/human.js";
import { syncBotApproval } from "../src/engine/publish.js";
import { loadPolicy } from "../src/policy/load.js";
import { FakeGitHub, file, prContext, REPO } from "./fakes.js";
import { POLICY_YAML } from "./policy-fixture.js";

const withApproval = (approval: string) =>
  loadPolicy(`${POLICY_YAML}\napproval:\n${approval}`, {}).policy;

function setup(approval: string, author = "alice") {
  const gh = new FakeGitHub();
  const pr = gh.addPr(1, [file("a.ts")], { authorLogin: author, headSha: "abcdef1234567890" });
  const ctx = prContext([file("a.ts")], {
    number: 1,
    headSha: "abcdef1234567890",
    author: { login: author, association: "OWNER", isBot: false },
  });
  const policy = withApproval(approval);
  const run = (extra: Partial<Parameters<typeof evaluateHumanApproval>[0]> = {}) =>
    evaluateHumanApproval({
      gh,
      repo: REPO,
      ctx,
      policy,
      matchedRules: [],
      recorded: [],
      clicks: [],
      buttonsAvailable: false,
      ...extra,
    });
  return { gh, pr, run };
}

describe("evaluateHumanApproval", () => {
  it("counts a maintainer's approving review on the current head only", async () => {
    const { pr, run } = setup("  human: [review]\n");
    pr.reviews.push({
      id: 1,
      userLogin: "boss",
      state: "APPROVED",
      commitId: "old",
      submittedAt: "1",
    });
    expect((await run()).approved).toBe(false);
    pr.reviews.push({
      id: 2,
      userLogin: "Boss",
      state: "APPROVED",
      commitId: "abcdef1234567890",
      submittedAt: "2",
    });
    expect(await run()).toMatchObject({
      approved: true,
      approvals: [{ by: "boss", method: "review" }],
    });
  });

  it("explains the self-approval limit when the author is the only maintainer", async () => {
    const { run } = setup("  human: [review]\n", "boss");
    const r = await run();
    expect(r.approved).toBe(false);
    expect(r.reason).toContain("GitHub does not allow approving your own pull request");
    expect(r.reason).not.toContain("/review-orchestrator approve");
  });

  // Protects: a sole-maintainer author is told that a comment works (with this head's SHA)
  // when comment approval is allowed, and not when a matched rule excludes it.
  it("mentions the comment command in the self-approval reason only where it works", async () => {
    const { run } = setup("  human: [review, comment]\n", "boss");
    const r = await run();
    expect(r.reason).toContain("GitHub does not allow approving your own pull request");
    expect(r.reason).toContain("comment `/review-orchestrator approve abcdef1`");
    const excluded = await run({ matchedRules: ["policy-self"] });
    expect(excluded.reason).not.toContain("/review-orchestrator approve");
  });

  it("accepts a button click by a maintainer with write access, bound to the head", async () => {
    const { gh, run } = setup("  human: [review, button]\n", "boss");
    const click = { by: "boss", headSha: "abcdef1234567890", at: "t" };
    expect((await run({ clicks: [click] })).approved).toBe(false); // not running as the App
    expect(await run({ clicks: [click], buttonsAvailable: true })).toMatchObject({
      approved: true,
      approvals: [{ by: "boss", method: "button" }],
    });
    expect(
      (await run({ clicks: [{ ...click, headSha: "other" }], buttonsAvailable: true })).approved,
    ).toBe(false);
    expect(
      (await run({ clicks: [{ ...click, by: "mallory" }], buttonsAvailable: true })).approved,
    ).toBe(false);
    gh.permissions.set("boss", "read");
    expect((await run({ clicks: [click], buttonsAvailable: true })).approved).toBe(false);
  });

  it("accepts a comment only when enabled, bound to the head SHA, and not for policy changes", async () => {
    const { pr, run } = setup("  human: [review, comment]\n", "boss");
    const comment = (body: string) => pr.comments.push({ userLogin: "boss", body, createdAt: "t" });
    comment("/review-orchestrator approve");
    expect((await run()).approved).toBe(false);
    comment("/review-orchestrator approve 1234567");
    expect((await run()).approved).toBe(false);
    comment("/review-orchestrator approve abcdef1");
    expect(await run()).toMatchObject({ approved: true, approvals: [{ method: "comment" }] });
    expect((await run({ matchedRules: ["policy-self"] })).approved).toBe(false);
  });

  it("ignores comments when the method is not enabled", async () => {
    const { pr, run } = setup("  human: [review]\n", "boss");
    pr.comments.push({
      userLogin: "boss",
      body: "/review-orchestrator approve abcdef1",
      createdAt: "t",
    });
    expect((await run()).approved).toBe(false);
  });
});

const decision = (headSha: string, conclusion: "success" | "action_required") =>
  ({
    pr: 1,
    headSha,
    resolution: { finalLevel: "L2" },
    strategyLevel: "L2",
    rule: { matched: [], requireHuman: false },
    steps: [{ reviewer: "self", role: "primary", state: "completed" }],
    gate: { conclusion, humanRequired: false, humanApproved: false },
  }) as never;

describe("syncBotApproval", () => {
  const enforce = loadPolicy(`${POLICY_YAML}\napproval:\n  bot: when_gate_passes\n`, {}).policy;

  it("approves once when the gate passes, and withdraws it on a new head", async () => {
    const gh = new FakeGitHub();
    gh.addPr(1, [file("a.ts")]);
    await syncBotApproval(gh, REPO, decision("h1", "success"), enforce, gh.botLogin);
    await syncBotApproval(gh, REPO, decision("h1", "success"), enforce, gh.botLogin);
    expect(gh.createdReviews).toHaveLength(1);
    await syncBotApproval(gh, REPO, decision("h2", "action_required"), enforce, gh.botLogin);
    expect(gh.dismissed).toHaveLength(1);
    expect(gh.createdReviews).toHaveLength(1);
  });

  it("does nothing in shadow mode or when turned off", async () => {
    const gh = new FakeGitHub();
    gh.addPr(1, [file("a.ts")]);
    const shadow = loadPolicy(
      `${POLICY_YAML.replace("mode: enforce", "mode: shadow")}\napproval:\n  bot: when_gate_passes\n`,
      {},
    ).policy;
    await syncBotApproval(gh, REPO, decision("h1", "success"), shadow, gh.botLogin);
    await syncBotApproval(
      gh,
      REPO,
      decision("h1", "success"),
      withApproval("  bot: off\n"),
      gh.botLogin,
    );
    expect(gh.createdReviews).toHaveLength(0);
  });
});
