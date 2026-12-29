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

  const approvalBody = async (steps: object[]) => {
    const gh = new FakeGitHub();
    gh.addPr(1, [file("a.ts")]);
    const d = { ...(decision("h1", "success") as object), steps } as never;
    await syncBotApproval(gh, REPO, d, enforce, gh.botLogin);
    return gh.createdReviews[0]?.body ?? "";
  };
  const done = { reviewer: "self", role: "primary", state: "completed" };

  // Protects: an approval given over findings below the threshold must not read as a clean one.
  it("names the findings it approves past, once per reviewer", async () => {
    const coderabbit = { reviewer: "coderabbit", state: "completed", findingsCount: 2 };
    const body = await approvalBody([
      { ...done, findingsCount: 1, maxSeverity: "medium" },
      { ...coderabbit, role: "sample", reviewedHead: "abcdef1234567890" },
      { ...coderabbit, role: "cascade", viaSample: true, reviewedHead: "abcdef1234567890" },
      { reviewer: "auditor", role: "audit", state: "completed", findingsCount: 4 },
    ]);
    expect(body).toContain(
      "- Findings reported: self: 1 (highest severity: medium), coderabbit: 2 (on abcdef1). This approval does not mean they are resolved.",
    );
  });

  it("counts the findings of a reviewer that ended unavailable", async () => {
    const body = await approvalBody([
      { ...done, state: "unavailable", findingsCount: 1, maxSeverity: "low" },
      { reviewer: "coderabbit", role: "fallback", state: "completed", findingsCount: 0 },
    ]);
    expect(body).toContain("- Findings reported: self: 1 (highest severity: low).");
  });

  it("has no findings line after a clean review", async () => {
    expect(await approvalBody([{ ...done, findingsCount: 0 }])).not.toContain("Findings");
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

const two = (self: string, human = "[review, comment]") =>
  setup(`  human: ${human}\n  self: ${self}\n`, "boss");
const say = (
  pr: { comments: { userLogin: string; body: string; createdAt: string }[] },
  by: string,
) =>
  pr.comments.push({
    userLogin: by,
    body: "/review-orchestrator approve abcdef1",
    createdAt: "t",
  });

describe("approval.self", () => {
  // Protects: the setting accepts exactly the three values and defaults to today's behavior.
  it("accepts never, except_policy and always, defaults to except_policy, rejects others", () => {
    expect(withApproval("  human: [review]\n").approval.self).toBe("except_policy");
    for (const v of ["never", "except_policy", "always"]) {
      expect(withApproval(`  self: ${v}\n`).approval.self).toBe(v);
    }
    expect(() => withApproval("  self: sometimes\n")).toThrow(/self/);
  });

  // Protects: with `never` the author's own comment is ignored on an ordinary change while
  // another maintainer's comment still counts.
  it("never: ignores the author's comment but counts another maintainer's", async () => {
    const { pr, run } = setup("  human: [review, comment]\n  self: never\n", "boss");
    pr.comments.push({
      userLogin: "boss",
      body: "/review-orchestrator approve abcdef1",
      createdAt: "t",
    });
    expect((await run()).approved).toBe(false);
    // A second maintainer in the fixture policy would be needed; use a policy where alice is one.
    const other = setup("  human: [review, comment]\n  self: never\n", "alice");
    other.pr.comments.push({
      userLogin: "boss",
      body: "/review-orchestrator approve abcdef1",
      createdAt: "t",
    });
    expect((await other.run()).approved).toBe(true);
  });

  // Protects: `except_policy` keeps today's behavior: the author's comment counts on an
  // ordinary change and not on a policy change.
  it("except_policy: author's comment counts except on policy-self", async () => {
    const { pr, run } = two("except_policy");
    say(pr, "boss");
    expect((await run()).approved).toBe(true);
    expect((await run({ matchedRules: ["policy-self"] })).approved).toBe(false);
  });

  // Protects: `always` lets the author's comment count on a policy change, while another
  // maintainer's comment still does not count there, and the author's counts on ordinary ones.
  it("always: author's comment counts on policy-self, others' do not", async () => {
    const { pr, run } = two("always");
    say(pr, "boss");
    expect((await run({ matchedRules: ["policy-self"] })).approved).toBe(true);
    expect((await run()).approved).toBe(true);
    const other = setup("  human: [review, comment]\n  self: always\n", "alice");
    say(other.pr, "boss");
    expect((await other.run({ matchedRules: ["policy-self"] })).approved).toBe(false);
    expect((await other.run()).approved).toBe(true);
  });

  // Protects: approvals recorded earlier are re-filtered by the current setting, so
  // switching to `never` withdraws the author's recorded approval.
  it("never: re-filters recorded approvals by the author", async () => {
    const recorded = [
      { by: "boss", method: "comment" as const, at: "t", headSha: "abcdef1234567890" },
    ];
    const never = two("never");
    expect((await never.run({ recorded })).approved).toBe(false);
    const ok = two("except_policy");
    expect((await ok.run({ recorded })).approved).toBe(true);
  });

  // Protects: the gate reason names the command under `always` on a policy change, and says
  // another maintainer must approve under `never`, never offering the command.
  it("names the right way in the sole-maintainer gate reason", async () => {
    const always = await two("always").run({ matchedRules: ["policy-self"] });
    expect(always.reason).toContain("comment `/review-orchestrator approve abcdef1`");
    const never = await two("never").run();
    expect(never.reason).toContain("another maintainer must approve");
    expect(never.reason).not.toContain("/review-orchestrator approve");
    const exceptPolicy = await two("except_policy").run({ matchedRules: ["policy-self"] });
    expect(exceptPolicy.reason).not.toContain("/review-orchestrator approve");
  });
});
