import { describe, expect, it, vi } from "vitest";
import { evaluateHumanApproval } from "../src/adapters/human.js";
import type { Decision } from "../src/core/types.js";
import {
  APPROVAL_GUIDANCE_MARKER,
  renderApprovalGuidance,
  syncApprovalGuidanceComment,
} from "../src/engine/approval-guidance.js";
import { loadPolicy } from "../src/policy/load.js";
import { jobFromEvent } from "../src/server/events.js";
import { FakeGitHub, file, prContext, REPO } from "./fakes.js";
import { POLICY_YAML } from "./policy-fixture.js";

const policyWith = (human: string) =>
  loadPolicy(`${POLICY_YAML}\napproval:\n  human: ${human}\n`, {}).policy;

const policySelf = (self: string, human = "[review, comment]") =>
  loadPolicy(`${POLICY_YAML}\napproval:\n  human: ${human}\n  self: ${self}\n`, {}).policy;

const HEAD = "06df3ee1234567890";

const decision = (
  over: {
    head?: string;
    author?: string;
    matched?: string[];
    mode?: "shadow" | "enforce";
    approved?: boolean;
    atMerge?: boolean;
    required?: boolean;
  } = {},
) =>
  ({
    headSha: over.head ?? HEAD,
    mode: over.mode ?? "enforce",
    author: { login: over.author ?? "boss", association: "OWNER" },
    rule: {
      level: "L4",
      floor: "L4",
      matched: over.matched ?? ["release"],
      requireHuman: true,
      unmatchedFiles: 0,
    },
    triage: { ok: true, proposedLevel: "L4", reasons: ["model text @x"] },
    strategyLevel: "L4",
    steps: [],
    gate: {
      humanRequired: over.required ?? true,
      humanApproved: over.approved ?? false,
      ...(over.atMerge ? { humanAtMerge: true } : {}),
      approvals: over.approved ? [{ by: "boss", method: "comment", at: "t", headSha: HEAD }] : [],
    },
  }) as unknown as Decision;

const ours = (gh: FakeGitHub) =>
  (gh.prs.get(1)?.comments ?? []).filter((c) => c.body.startsWith(APPROVAL_GUIDANCE_MARKER));

const sync = (gh: FakeGitHub, d: Decision, human = "[review, comment]", buttons = false) =>
  syncApprovalGuidanceComment(gh, REPO, 1, d, policyWith(human), undefined, buttons);

describe("approval guidance comment", () => {
  // Protects: a sole maintainer who authored the PR is told the exact comment command for
  // this commit, and is not offered a review approval GitHub would refuse.
  it("gives the command and no review option to a sole-maintainer author", async () => {
    const gh = new FakeGitHub();
    gh.addPr(1, [file("a.ts")]);
    await sync(gh, decision());
    expect(ours(gh)).toHaveLength(1);
    const body = ours(gh)[0]?.body ?? "";
    expect(body.split("\n").map((l) => l.trim())).toContain("/review-orchestrator approve 06df3ee");
    expect(body).toContain("Maintainer approval needed for `06df3ee`");
    expect(body).toContain("rule `release` requires a maintainer");
    expect(body).not.toContain("- Approve the pull request");
    expect(body).toContain("does not let the author");
    expect(body).not.toContain("model text");
  });

  // Protects: a change to the review policy never advertises comment approval, because
  // comments do not count for it.
  it("says comments do not count for policy-self changes", async () => {
    const body = renderApprovalGuidance(
      decision({ matched: ["policy-self"], author: "alice" }),
      policyWith("[review, comment]"),
      { buttonsAvailable: false },
    );
    expect(body).not.toContain("/review-orchestrator approve 06df3ee");
    expect(body).toContain("Comments do not count for changes to the review policy");
    expect(body).toContain("approve with a review.");
    expect(body).toContain("- Approve the pull request");
  });

  // Protects: for a sole-maintainer author of a policy change, the comment does not tell them
  // to approve by review right after saying GitHub does not let them (as on HardwareVisualizer
  // #3129); it only says comments do not count, next to the admin bypass.
  it("does not suggest a review a sole-maintainer author cannot give", () => {
    const body = renderApprovalGuidance(
      decision({ matched: ["policy-self"] }),
      policyWith("[review, comment]"),
      { buttonsAvailable: false },
    );
    expect(body).toContain("does not let the author");
    expect(body).toContain("repository admin can merge by bypassing the rule");
    expect(body).toContain(
      "Comments do not count for changes to the review policy or its instruction files.",
    );
    expect(body).not.toContain("approve with");
  });

  // Protects: when no method works for the author, the comment says who can still merge.
  it("points to an admin bypass when nothing works for the author", () => {
    const body = renderApprovalGuidance(decision(), policyWith("[review]"), {
      buttonsAvailable: false,
    });
    expect(body).toContain("repository admin can merge by bypassing the rule");
  });

  // Protects: the Approve button is only mentioned when running as the GitHub App.
  it("mentions the Approve button only with buttons available", () => {
    const p = policyWith("[review, comment, button]");
    expect(renderApprovalGuidance(decision(), p, { buttonsAvailable: true })).toContain(
      "**Approve** button",
    );
    expect(renderApprovalGuidance(decision(), p, { buttonsAvailable: false })).not.toContain(
      "**Approve** button",
    );
  });

  // Protects: shadow mode and merge-time approval never wait for anyone, so nothing is posted.
  it("posts nothing in shadow mode, at merge, or when no maintainer is required", async () => {
    for (const d of [
      decision({ mode: "shadow" }),
      decision({ atMerge: true }),
      decision({ required: false }),
    ]) {
      const gh = new FakeGitHub();
      gh.addPr(1, [file("a.ts")]);
      await sync(gh, d);
      expect(ours(gh)).toHaveLength(0);
    }
  });

  // Protects: a later approval turns the same comment into a short note that does not
  // notify, and no second comment appears.
  it("becomes an approved note once a maintainer approves", async () => {
    const gh = new FakeGitHub();
    gh.addPr(1, [file("a.ts")]);
    await sync(gh, decision());
    await sync(gh, decision({ approved: true }));
    expect(ours(gh)).toHaveLength(1);
    expect(ours(gh)[0]?.body).toContain("Approved by @​boss for `06df3ee`");
    expect(ours(gh)[0]?.body).not.toContain("/review-orchestrator approve");
  });

  // Protects: no longer requiring a maintainer updates the existing comment, but never
  // creates one just to say so.
  it("notes that approval is no longer needed", async () => {
    const gh = new FakeGitHub();
    gh.addPr(1, [file("a.ts")]);
    await sync(gh, decision({ required: false }));
    expect(ours(gh)).toHaveLength(0);
    await sync(gh, decision());
    await sync(gh, decision({ required: false }));
    expect(ours(gh)).toHaveLength(1);
    expect(ours(gh)[0]?.body).toContain("No maintainer approval needed for `06df3ee`");
  });

  // Protects: a new head that needs approval gets a new comment at the end of the
  // conversation (an edit far up the thread went unnoticed), and the old one goes away.
  it("posts a new comment for a new head and deletes the old one", async () => {
    const gh = new FakeGitHub();
    const pr = gh.addPr(1, [file("a.ts")]);
    await sync(gh, decision());
    const first = ours(gh)[0]?.id;
    pr.comments.push({ id: 9000, userLogin: "someone", body: "later", createdAt: "t" });
    await sync(gh, decision({ head: "fedcba9876543210" }));
    expect(ours(gh)).toHaveLength(1);
    expect(ours(gh)[0]?.id).not.toBe(first);
    expect(pr.comments.at(-1)?.body).toContain("/review-orchestrator approve fedcba9");
    expect(ours(gh)[0]?.body).not.toContain("06df3ee");
  });

  // Protects: a change of content on the same head (an approval method) is an edit.
  it("edits the comment when only the content changes on the same head", async () => {
    const gh = new FakeGitHub();
    gh.addPr(1, [file("a.ts")]);
    await sync(gh, decision());
    const first = ours(gh)[0]?.id;
    await sync(gh, decision(), "[review, comment, button]", true);
    expect(ours(gh)).toHaveLength(1);
    expect(ours(gh)[0]?.id).toBe(first);
    expect(ours(gh)[0]?.body).toContain("Approve** button");
  });

  // Protects: an approved note on an earlier head is replaced by a new request, so the
  // maintainer hears that the new commit needs approval again.
  it("posts again when a new head waits after an approved one", async () => {
    const gh = new FakeGitHub();
    gh.addPr(1, [file("a.ts")]);
    await sync(gh, decision());
    await sync(gh, decision({ approved: true }));
    const note = ours(gh)[0]?.id;
    await sync(gh, decision({ head: "fedcba9876543210" }));
    expect(ours(gh)).toHaveLength(1);
    expect(ours(gh)[0]?.id).not.toBe(note);
    expect(ours(gh)[0]?.body).toContain("needed for `fedcba9`");
  });

  // Protects: an unchanged run does not edit the comment (no needless notifications).
  it("does not update when nothing changed", async () => {
    const gh = new FakeGitHub();
    gh.addPr(1, [file("a.ts")]);
    const spy = vi.spyOn(gh, "updateIssueComment");
    await sync(gh, decision());
    await sync(gh, decision());
    expect(spy).not.toHaveBeenCalled();
    expect(ours(gh)).toHaveLength(1);
  });

  // Protects: the orchestrator's own guidance comment, which contains the command line,
  // never counts as a maintainer's approval.
  it("is not counted as an approval", async () => {
    const gh = new FakeGitHub();
    gh.addPr(1, [file("a.ts")], { authorLogin: "boss", headSha: HEAD });
    await sync(gh, decision());
    expect(ours(gh)[0]?.body).toContain("/review-orchestrator approve 06df3ee");
    const result = await evaluateHumanApproval({
      gh,
      repo: REPO,
      ctx: prContext([file("a.ts")], {
        number: 1,
        headSha: HEAD,
        author: { login: "boss", association: "OWNER", isBot: false },
      }),
      policy: policyWith("[review, comment]"),
      matchedRules: [],
      recorded: [],
      clicks: [],
      buttonsAvailable: false,
    });
    expect(result.approved).toBe(false);
  });
});

const render = (self: string, matched: string[]) =>
  renderApprovalGuidance(decision({ matched }), policySelf(self), { buttonsAvailable: false });

describe("approval guidance and approval.self", () => {
  // Protects: under `always` a sole maintainer on a policy change is given the comment
  // command and is not told that comments do not count.
  it("always: shows the command for the author on a policy change", () => {
    const body = render("always", ["policy-self"]);
    expect(body.split("\n").map((l) => l.trim())).toContain("/review-orchestrator approve 06df3ee");
    expect(body).not.toContain("Comments do not count");
  });

  // Protects: under `never` a sole maintainer is never shown the command and is told
  // another maintainer must approve.
  it("never: no command, says another maintainer must approve", () => {
    const body = render("never", ["release"]);
    expect(body).not.toContain("/review-orchestrator approve");
    expect(body).toContain("another maintainer must approve");
    expect(body).toContain("admin can merge by bypassing");
  });

  // Protects: `except_policy` keeps the existing wording on a policy change.
  it("except_policy: unchanged on a policy change", () => {
    const body = render("except_policy", ["policy-self"]);
    expect(body).not.toContain("/review-orchestrator approve");
    expect(body).toContain("Comments do not count for changes to the review policy");
  });
});

describe("issue_comment events from bots", () => {
  const base = { installation: { id: 7 }, repository: { full_name: "o/r" } };
  const comment = (sender: Record<string, unknown>) => ({
    ...base,
    action: "created",
    sender,
    issue: { number: 3, pull_request: {} },
    comment: { body: "/review-orchestrator approve 06df3ee" },
  });
  const opts = { appId: 42, now: new Date() };

  // Protects: the App does not re-run on its own guidance comment, while a human's
  // approval comment still starts a run.
  it("ignores comments sent by a bot", () => {
    expect(
      jobFromEvent("issue_comment", comment({ login: "app[bot]", type: "Bot" }), opts),
    ).toBeNull();
    expect(jobFromEvent("issue_comment", comment({ login: "app[bot]" }), opts)).toBeNull();
    expect(
      jobFromEvent("issue_comment", comment({ login: "boss", type: "User" }), opts),
    ).toMatchObject({ number: 3 });
  });
});

const blockingPolicy = (self = "always") =>
  loadPolicy(
    `${POLICY_YAML.replace(
      "L3: { type: review, reviewers: [coderabbit], fallback: self }",
      "L3: { type: review, reviewers: [coderabbit], fallback: self, block_on: {} }",
    )}\napproval:\n  human: [review, comment]\n  self: ${self}\n`,
    {},
  ).policy;
const heldByCodeRabbit = (matched: string[], author = "alice"): Decision => {
  const d = decision({ matched, author });
  return {
    ...d,
    strategyLevel: "L3",
    triage: { ...d.triage, requiresMaintainer: false },
    steps: [
      { reviewer: "coderabbit", role: "primary", state: "completed", changesRequested: true },
    ],
  };
};
const renderHeld = (d: Decision, self?: string) =>
  renderApprovalGuidance(d, blockingPolicy(self), { buttonsAvailable: false });

describe("approval guidance with a CodeRabbit change request", () => {
  // Protects: the command is offered without a raw mention CodeRabbit could act on, and
  // says an approval is still needed only when something else asks for one.
  it("offers the approve command, and keeps the rest of the requirement", () => {
    const only = renderHeld(heldByCodeRabbit([]));
    expect(only).toContain("<code>&#64;coderabbitai approve</code>");
    expect(only).not.toContain("@coderabbitai");
    expect(only).not.toContain("still needed");
    expect(renderHeld(heldByCodeRabbit(["release"]))).toContain("still needed for the rest");
  });

  // Protects: the comment names the reviewer that holds the gate, also when a rule asks for a
  // maintainer as well.
  it("says which reviewer requested changes", () => {
    expect(renderHeld(heldByCodeRabbit([]))).toContain("Why: `coderabbit` requested changes.");
    expect(renderHeld(heldByCodeRabbit(["release"]))).toContain(
      "Why: `coderabbit` requested changes; rule `release` requires a maintainer.",
    );
  });

  // Protects: a hold by severity names the reviewer and the severity.
  it("says which reviewer reported the finding that holds the gate", () => {
    const d = heldByCodeRabbit([]);
    d.steps = [{ reviewer: "self", role: "fallback", state: "completed", maxSeverity: "high" }];
    expect(renderHeld(d)).toContain("Why: `self` reported a finding of high severity.");
  });

  // Protects: a command that would not count is not offered.
  it("is not offered to a sole-maintainer author under never", () => {
    expect(renderHeld(heldByCodeRabbit([], "boss"), "never")).not.toContain("coderabbitai");
  });
});
