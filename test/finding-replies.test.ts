import { describe, expect, it } from "vitest";
import { SELF_REVIEW_MARKER } from "../src/adapters/self.js";
import {
  acceptanceRange,
  classifyReply,
  commitsNamed,
  decidingReply,
  zeroReplyTally,
} from "../src/core/reply.js";
import { collectFeedback } from "../src/engine/feedback.js";
import type { ReviewCommentInfo } from "../src/github/port.js";
import { FakeGitHub, file, REPO } from "./fakes.js";

describe("classifyReply", () => {
  it.each([
    "Fixed in 74229ba5: each step now reads its own bucket.",
    "Agreed. Fixed in 2341d857: the recovery path runs `terminate_all`.",
    "Confirmed in the browser and fixed in e8c5c314: the title takes focus.",
    "Right: triage never asks for a maintainer. Fixed in d7814b5.",
    "Confirmed. The state now lives in a shared module.",
    "Updated the description.",
    "修正しました（74229ba5）。",
  ])("reads a stated fix as accepted: %s", (body) => {
    expect(classifyReply(body)).toBe("accepted");
  });

  it.each([
    "No change needed; the root file keeps this rule.",
    "Declined. The scenario needs the cable to be unplugged.",
    "Not changing this here. The comparison is off by one row in 60,000.",
    "Thanks. I checked how the tests run, and I'm leaving the tests as they are.",
    "対応不要です。既存の処理で防いでいます。",
  ])("reads a stated refusal as declined: %s", (body) => {
    expect(classifyReply(body)).toBe("declined");
  });

  // Protects: a reply that could be read either way is never guessed.
  it.each([
    "",
    "Thanks!",
    "Tracked in #3169, per the maintainer's decision.",
    "Partly changed in fbbe7d5f: a low value no longer proves it.",
    "Behaviour kept, comment corrected in dedaabcb.",
    "Confirmed this is a false positive.",
    "This was already fixed in 74229ba5 before the review.",
    "This isn't fixed in 74229ba5.",
    "It will be fixed in a later PR.",
    "一部のみ対応しました。",
  ])("leaves anything else unclear: %s", (body) => {
    expect(classifyReply(body)).toBe("unclear");
  });

  // Protects: only the author's own opening words decide, not text they quote or paste.
  it("ignores quotes, code, HTML comments, signatures and later sentences", () => {
    expect(classifyReply("> Fixed in 74229ba5\n\nWhat does this mean?")).toBe("unclear");
    expect(classifyReply("```\nFixed in 74229ba5\n```\nSee the log.")).toBe("unclear");
    expect(classifyReply("<!-- Fixed in 74229ba5 -->\nHm.")).toBe("unclear");
    expect(classifyReply("Hm.\n\n---\nFixed by a bot")).toBe("unclear");
    expect(classifyReply("One. Two. Fixed in 74229ba5.")).toBe("unclear");
  });

  // Protects: hostile text costs bounded time.
  it("handles very long input quickly", () => {
    const start = performance.now();
    for (const s of ["a ", "`", "<!--", "```", "not ", "leaving a "]) classifyReply(s.repeat(1e5));
    expect(performance.now() - start).toBeLessThan(1000);
  });
});

describe("reply helpers", () => {
  it("lists commit ids once, and not other words or numbers", () => {
    expect(commitsNamed("Fixed in 74229BA5 and `74229ba5`, see #3169 and deadbeefxyz.")).toEqual([
      "74229ba5",
    ]);
  });

  it("uses the latest reply with a plain answer", () => {
    expect(decidingReply([]).label).toBe("none");
    expect(decidingReply(["Hm."]).label).toBe("unclear");
    expect(decidingReply(["Declined.", "Fixed in 74229ba5.", "Thanks!"]).label).toBe("accepted");
  });

  it("gives the range that the unclear replies leave open", () => {
    const t = { ...zeroReplyTally(), read: 11, accepted: 6, declined: 1, unclear: 3 };
    expect(acceptanceRange(t)).toEqual({ low: 60, high: 90 });
    expect(acceptanceRange({ ...zeroReplyTally(), read: 2 })).toBeNull();
  });
});

const outcome = async (gh: FakeGitHub) => (await collectFeedback(gh, REPO, 1, "alice"))[0]?.reply;

describe("collectFeedback replies", () => {
  const SHA = "74229ba5".padEnd(40, "0");

  async function setup(replies: Partial<ReviewCommentInfo>[]) {
    const gh = new FakeGitHub();
    gh.addPr(1, [file("a.ts")]);
    gh.permissions.set("stranger", "read");
    const reviewId = await gh.createReview(REPO, 1, {
      event: "COMMENT",
      body: `<!-- ${SELF_REVIEW_MARKER}:self:abcdef1234567 -->\n#### Automated review`,
      commitId: "abcdef1234567",
      comments: [{ path: "a.ts", line: 1, body: "x" }],
    });
    const id = gh.prs.get(1)?.lineComments.find((c) => c.reviewId === reviewId)?.id as number;
    const base = { userLogin: "alice", userType: "User", path: "a.ts", body: "" };
    gh.pullReviewComments.set(1, [
      { ...base, id, userLogin: "github-actions[bot]", createdAt: "2026-12-01T10:00:00Z" },
      ...replies.map((r, i) => ({
        ...base,
        id: id + 1 + i,
        inReplyToId: id,
        createdAt: "2026-12-01T12:00:00Z",
        ...r,
      })),
    ]);
    gh.commits.set(1, [{ sha: SHA, authorLogin: "alice", verified: true }]);
    gh.commitChanges.set(SHA, { committedAt: "2026-12-01T11:00:00Z", paths: ["a.ts"] });
    return gh;
  }

  it("confirms a named commit that changed the file after the finding", async () => {
    const gh = await setup([{ body: "Fixed in 74229ba5." }]);
    expect(await outcome(gh)).toEqual({ label: "accepted", commitConfirmed: true });
  });

  // Protects: naming a commit is not enough; it must be this pull request's later change to the file.
  it("does not confirm an earlier commit, another file or a commit outside the pull request", async () => {
    const fixed = { label: "accepted", commitConfirmed: false };
    const early = await setup([{ body: "Fixed in 74229ba5." }]);
    early.commitChanges.set(SHA, { committedAt: "2026-12-01T09:00:00Z", paths: ["a.ts"] });
    expect(await outcome(early)).toEqual(fixed);
    const elsewhere = await setup([{ body: "Fixed in 74229ba5." }]);
    elsewhere.commitChanges.set(SHA, { committedAt: "2026-12-01T11:00:00Z", paths: ["b.ts"] });
    expect(await outcome(elsewhere)).toEqual(fixed);
    const foreign = await setup([{ body: "Fixed in deadbee1." }]);
    expect(await outcome(foreign)).toEqual(fixed);
    expect(foreign.commitsRead).toEqual([]);
  });

  // Protects: replies count under the same rule as reactions.
  it("ignores replies by bots and by users without access", async () => {
    const gh = await setup([
      { body: "Fixed in 74229ba5.", userLogin: "stranger" },
      { body: "Fixed in 74229ba5.", userLogin: "some-app", userType: "Bot" },
    ]);
    expect(await outcome(gh)).toEqual({ label: "none", commitConfirmed: false });
  });

  // Protects: untrusted reply text does not reach the replay file.
  it("records the outcome without the text of the reply", async () => {
    const gh = await setup([{ body: "Declined. SECRET-TEXT" }]);
    const out = await collectFeedback(gh, REPO, 1, "alice");
    expect(out[0]?.reply).toEqual({ label: "declined", commitConfirmed: false });
    expect(JSON.stringify(out)).not.toContain("SECRET-TEXT");
  });
});
