import { describe, expect, it } from "vitest";
import { selfReviewSha, SelfReviewer } from "../src/adapters/self.js";
import type { RunContext } from "../src/adapters/types.js";
import { FakeGitHub, FakeLlm, file, prContext, REPO } from "./fakes.js";
import { fixturePolicy } from "./policy-fixture.js";

const PATCH = "@@ -1,2 +1,2 @@\n ctx\n+added";
const finding = {
  path: "src/a.ts",
  line: 2,
  severity: "high",
  title: "bug",
  body: "b",
  evidence: "added",
};

function setup(headSha: string, gh = new FakeGitHub(), botLogin?: string) {
  const files = [file("src/a.ts", { patch: PATCH })];
  const pr = gh.prs.get(1) ?? gh.addPr(1, files);
  const rc: RunContext = {
    gh,
    repo: REPO,
    ctx: prContext(files, { headSha }),
    policy: fixturePolicy().policy,
    env: {},
    dryRun: false,
    now: () => new Date("2026-12-12T00:00:00Z"),
    debounce: async () => "ready",
    log: (m) => logs.push(m),
    ...(botLogin ? { botLogin } : {}),
  };
  const logs: string[] = [];
  const llm = new FakeLlm({
    review: { summary: "s", verdict: "approve", verdict_reason: "looks fine", findings: [finding] },
  });
  return { gh, pr, rc, logs, reviewer: new SelfReviewer("self", llm, 50_000) };
}

const m = (id: string, sha: string) => `<!-- review-orchestrator:self-review:${id}:${sha} -->\nx`;

describe("selfReviewSha", () => {
  it("reads the sha only from a body that starts with this reviewer's marker", () => {
    expect(selfReviewSha(m("self", "abc1234"), "self")).toBe("abc1234");
    expect(selfReviewSha(m("other", "abc1234"), "self")).toBeNull();
    expect(selfReviewSha(`quoted:\n${m("self", "abc1234")}`, "self")).toBeNull();
    expect(selfReviewSha("plain", "self")).toBeNull();
  });
});

describe("SelfReviewer: superseding earlier reviews", () => {
  it("collapses the threads of an older head's review and rewrites its body to a one-line note", async () => {
    const first = setup("aaaaaaa1111");
    await first.reviewer.trigger(first.rc);
    const old = first.gh.commentReviews[0];
    expect(old?.comments).toHaveLength(1);

    const second = setup("bbbbbbb2222", first.gh);
    await second.reviewer.trigger(second.rc);

    const oldReview = first.pr.reviews.find((r) => r.id === old?.id);
    expect(oldReview?.body).toBe(
      "<!-- review-orchestrator:self-review:self:aaaaaaa1111 -->\n_Superseded by review of bbbbbbb._",
    );
    const oldThreads = first.gh.minimized;
    expect(oldThreads).toHaveLength(1);
    // The newest review stays untouched and is not minimized.
    const newest = first.pr.reviews.at(-1);
    expect(newest?.body).toContain("Automated review");
    expect(newest?.body).toContain("bbbbbbb");
  });

  it("does not touch the review of the head being reviewed, another reviewer's, or a user's quote", async () => {
    const gh = new FakeGitHub();
    const s = setup("aaaaaaa1111", gh);
    s.pr.reviews.push(
      {
        id: 1,
        userLogin: "x",
        state: "COMMENTED",
        commitId: "c",
        submittedAt: null,
        body: "<!-- review-orchestrator:self-review:other:ccccccc3333 -->\nother reviewer",
      },
      {
        id: 2,
        userLogin: "x",
        state: "COMMENTED",
        commitId: "c",
        submittedAt: null,
        body: "see:\n<!-- review-orchestrator:self-review:self:ddddddd4444 -->",
      },
    );
    await s.reviewer.trigger(s.rc);
    expect(s.pr.reviews.find((r) => r.id === 1)?.body).toContain("other reviewer");
    expect(s.pr.reviews.find((r) => r.id === 2)?.body).toContain("see:");
    expect(gh.minimized).toEqual([]);
  });

  it("minimizes old issue-comment fallbacks, but only this reviewer's, from the bot, for older heads", async () => {
    const gh = new FakeGitHub();
    const s = setup("bbbbbbb2222", gh, "github-actions[bot]");
    const mk = (id: number, userLogin: string, body: string) =>
      s.pr.comments.push({
        id,
        nodeId: `IC_${id}`,
        userLogin,
        body,
        createdAt: "2026-12-01T00:00:00Z",
      });
    mk(
      101,
      "github-actions[bot]",
      "<!-- review-orchestrator:self-review:self:aaaaaaa1111 -->\nold",
    );
    mk(
      102,
      "github-actions[bot]",
      "<!-- review-orchestrator:self-review:other:aaaaaaa1111 -->\nother",
    );
    mk(103, "mallory", "<!-- review-orchestrator:self-review:self:aaaaaaa1111 -->\nforged");
    mk(
      104,
      "github-actions[bot]",
      "<!-- review-orchestrator:self-review:self:bbbbbbb2222 -->\ncurrent",
    );
    mk(105, "alice", "unrelated");
    await s.reviewer.trigger(s.rc);
    expect(gh.minimized).toEqual(["IC_101"]);
  });

  it("is idempotent: an already superseded review is not processed again", async () => {
    const first = setup("aaaaaaa1111");
    await first.reviewer.trigger(first.rc);
    const second = setup("bbbbbbb2222", first.gh);
    await second.reviewer.trigger(second.rc);
    const before = first.gh.minimized.length;
    const third = setup("ccccccc3333", first.gh);
    await third.reviewer.trigger(third.rc);
    // Only the second review's thread is newly minimized; the first is already superseded.
    expect(first.gh.minimized.length).toBe(before + 1);
  });

  it("logs and carries on when minimizing fails, so the run never fails because of it", async () => {
    const first = setup("aaaaaaa1111");
    await first.reviewer.trigger(first.rc);
    first.gh.minimizeError = new Error("Resource not accessible by integration");
    const second = setup("bbbbbbb2222", first.gh);
    const r = await second.reviewer.trigger(second.rc);
    expect(r.state).toBe("completed");
    expect(second.logs.join("\n")).toContain("could not minimize");
    // The body is still rewritten, so the old review no longer claims to be current.
    expect(first.pr.reviews[0]?.body).toContain("Superseded by review of bbbbbbb");
  });
});
