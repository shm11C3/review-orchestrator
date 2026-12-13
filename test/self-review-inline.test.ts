import { describe, expect, it } from "vitest";
import { SelfReviewer } from "../src/adapters/self.js";
import type { RunContext } from "../src/adapters/types.js";
import { commentableLines } from "../src/core/diff.js";
import { fixturePolicy } from "./policy-fixture.js";
import { FakeGitHub, FakeLlm, file, prContext, REPO } from "./fakes.js";

const PATCH = [
  "@@ -1,3 +1,4 @@ fn",
  " ctx1",
  "-removed",
  "+added2",
  "+added3",
  " ctx4",
  "\\ No newline at end of file",
  "@@ -20,2 +21,2 @@",
  " ctx21",
  "+added22",
].join("\n");

describe("commentableLines: which new-side lines a review comment may target", () => {
  it("counts context and added lines of every hunk, skips removed lines and the no-newline marker", () => {
    expect([...commentableLines(PATCH)]).toEqual([1, 2, 3, 4, 21, 22]);
  });

  it("does not count the empty string after a trailing newline as a line (GitHub would reject the review)", () => {
    expect([...commentableLines("@@ -1,1 +1,2 @@\n a\n+b\n")]).toEqual([1, 2]);
  });

  it("returns nothing for a missing patch or one without hunk headers", () => {
    expect(commentableLines(undefined).size).toBe(0);
    expect(commentableLines("@@\n-a\n+b").size).toBe(0);
  });

  it("handles single-line hunk headers without a count", () => {
    expect([...commentableLines("@@ -1 +1 @@\n+x")]).toEqual([1]);
  });
});

function setup(
  files: ReturnType<typeof file>[],
  findings: { path: string; line: number; title: string; evidence_path?: string }[],
) {
  const gh = new FakeGitHub();
  const pr = gh.addPr(1, files);
  const ctx = prContext(files);
  const rc: RunContext = {
    gh,
    repo: REPO,
    ctx,
    policy: fixturePolicy().policy,
    env: {},
    dryRun: false,
    now: () => new Date("2026-12-12T00:00:00Z"),
    debounce: async () => "ready",
    log: () => {},
  };
  const llm = new FakeLlm({
    review: {
      summary: "Overall ok",
      verdict: "approve",
      verdict_reason: "fine",
      findings: findings.map((f) => ({
        ...f,
        severity: "high",
        body: "details",
        evidence: "added2",
      })),
    },
  });
  return { gh, pr, rc, llm };
}

describe("SelfReviewer: posting as a pull request review", () => {
  it("puts findings inside a hunk on review threads and the rest in the review body", async () => {
    const { gh, pr, rc, llm } = setup(
      [file("src/a.ts", { patch: PATCH })],
      [
        { path: "src/a.ts", line: 3, title: "in diff" },
        { path: "src/a.ts", line: 2000, title: "outside hunks" },
        { path: "src/a.ts", line: 0, title: "no line" },
        { path: "src/other.ts", line: 3, title: "unknown file", evidence_path: "src/a.ts" },
      ],
    );
    const r = await new SelfReviewer("self", llm, 50_000).trigger(rc);
    expect(pr.comments).toHaveLength(0);
    const posted = gh.commentReviews[0];
    expect(posted?.comments).toEqual([
      { path: "src/a.ts", line: 3, body: expect.stringContaining("in diff") },
    ]);
    expect(posted?.body).toContain("review-orchestrator:self-review:self:head000");
    expect(posted?.body).toContain("Overall ok");
    expect(posted?.body).toContain("outside hunks");
    expect(posted?.body).toContain("no line");
    expect(posted?.body).toContain("unknown file");
    expect(posted?.body).not.toContain("in diff");
    expect(posted?.body).toContain("1 more finding(s) are posted as inline comments");
    // Observation is unchanged: all four findings count, severity is the maximum.
    expect(r).toMatchObject({ state: "completed", findingsCount: 4, maxSeverity: "high" });
  });

  it("never anchors a finding to a withheld file, which the model should not have seen", async () => {
    const { gh, rc, llm } = setup(
      [file("docs/secret.md", { patch: PATCH })],
      [
        { path: "docs/secret.md", line: 2, title: "hallucinated" },
        { path: "src/a.ts", line: 2, title: "x" },
      ],
    );
    await new SelfReviewer("self", llm, 50_000, ["docs/**"]).trigger(rc).catch(() => {});
    // The only changed file is withheld, so nothing is posted at all.
    expect(gh.commentReviews).toHaveLength(0);

    const two = setup(
      [file("docs/secret.md", { patch: PATCH }), file("src/a.ts", { patch: PATCH })],
      [{ path: "docs/secret.md", line: 2, title: "hallucinated" }],
    );
    await new SelfReviewer("self", two.llm, 50_000, ["docs/**"]).trigger(two.rc);
    expect(two.gh.commentReviews[0]?.comments).toEqual([]);
    // Evidence from a withheld file is never accepted, so the finding is not posted at all.
    expect(two.gh.commentReviews[0]?.body).not.toContain("hallucinated");
  });

  it("posts a body-only review when no finding can be placed", async () => {
    const { gh, rc, llm } = setup([file("src/a.ts", { patch: PATCH })], []);
    await new SelfReviewer("self", llm, 50_000).trigger(rc);
    expect(gh.commentReviews[0]?.comments).toEqual([]);
    expect(gh.commentReviews[0]?.body).toContain("No findings.");
  });

  it("falls back to one issue comment with every finding when GitHub rejects the review", async () => {
    const { gh, pr, rc, llm } = setup(
      [file("src/a.ts", { patch: PATCH })],
      [{ path: "src/a.ts", line: 3, title: "in diff" }],
    );
    gh.createReviewError = Object.assign(new Error("Unprocessable Entity"), { status: 422 });
    const r = await new SelfReviewer("self", llm, 50_000).trigger(rc);
    expect(gh.commentReviews).toHaveLength(0);
    expect(pr.comments).toHaveLength(1);
    expect(pr.comments[0]?.body).toContain("review-orchestrator:self-review:self:head000");
    expect(pr.comments[0]?.body).toContain("in diff");
    expect(r.state).toBe("completed");
  });
});
