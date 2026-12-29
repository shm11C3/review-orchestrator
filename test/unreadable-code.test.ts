import { describe, expect, it } from "vitest";
import { RepositoryTools } from "../src/adapters/repository-tools.js";
import { blockingFinding, unreviewedHead } from "../src/core/strategy.js";
import type { ReviewStep } from "../src/core/types.js";
import { handlePullRequest } from "../src/engine/handle.js";
import type { StrategyConfig } from "../src/policy/schema.js";
import { FakeGitHub, FakeToolLlm, file, REPO } from "./fakes.js";
import { POLICY_YAML } from "./policy-fixture.js";

const DEEP = "app/src/features/hardware/insights/deep.rs";
const rateLimited = () =>
  Object.assign(new Error("API rate limit exceeded for installation"), { status: 403 });

/** More shallow files than one search may fetch one by one, and source far below the root. */
function bigRepo() {
  const gh = new FakeGitHub();
  for (let i = 0; i < 400; i++) gh.addHeadFile(`doc${i}.md`, `page ${i}`);
  gh.addHeadFile(DEEP, "fn deep_needle() {}\n");
  return gh;
}
const tools = (gh: FakeGitHub, exclude: string[] = []) => {
  const t = new RepositoryTools({
    gh,
    repo: REPO,
    headSha: "head000",
    baseSha: "base000",
    exclude,
    retryDelayMs: 0,
  });
  return { t, call: (name: string, input: unknown) => t.handlers[name]!(input) };
};

describe("search over the head commit's archive", () => {
  // Protects: a search from the root reaches source in deep directories, with one request.
  it("finds a match below more than 150 shallower files without a request per file", async () => {
    const gh = bigRepo();
    const { call } = tools(gh);
    const found = await call("search", { pattern: "deep_needle" });
    expect(found.text).toContain(`${DEEP}:1: fn deep_needle() {}`);
    expect(found.text).not.toContain("not evidence of absence");
    await call("search", { pattern: "page 399" });
    await call("read_file", { path: DEEP });
    expect(gh.archiveCalls).toBe(1);
    expect(gh.blobCalls).toBe(0);
  });

  // Protects: matches past the shown ones still name their files, so shallow files cannot
  // hide the source.
  it("names the files with more matches than it shows", async () => {
    const gh = new FakeGitHub();
    gh.addHeadFile("notes.md", "needle\n".repeat(70));
    gh.addHeadFile(DEEP, "needle\nneedle\n");
    const { text } = await tools(gh).call("search", { pattern: "needle" });
    expect(text).toContain("72 match(es)");
    expect(text).toContain(`More matches in: notes.md (10), ${DEEP} (2)`);
  });

  // Protects: a pull request cannot hide a file from the reviewer with export-ignore.
  it("fetches files the archive left out, and says when some were not searched", async () => {
    const gh = bigRepo();
    gh.archiveOmits.add(DEEP);
    const found = await tools(gh).call("search", { pattern: "deep_needle" });
    expect(found.text).toContain(`${DEEP}:1:`);
    expect(gh.blobCalls).toBe(1);
    for (const e of gh.tree) gh.archiveOmits.add(e.path);
    const { t, call } = tools(gh);
    const partial = await call("search", { pattern: "deep_needle" });
    expect(partial.text).toContain("searched 150 of 401 files");
    expect(partial.text).toContain("not evidence of absence");
    expect(t.hasUnreadable()).toBe(false);
  });

  // Protects: ADR 0012 also holds for the archive, which contains excluded files.
  it("never shows an excluded file that is in the archive", async () => {
    const { call } = tools(bigRepo(), ["app/**"]);
    expect((await call("search", { pattern: "deep_needle" })).text).toBe("0 match(es)");
  });

  // Protects: without the archive the search is bounded as before, not broken.
  it("falls back to single files when the archive cannot be loaded", async () => {
    const gh = new FakeGitHub();
    gh.addHeadFile("a.ts", "needle");
    gh.getArchive = async () => Promise.reject(new Error("codeload is down"));
    const { t, call } = tools(gh);
    expect((await call("search", { pattern: "needle" })).text).toContain("a.ts:1");
    expect(t.hasUnreadable()).toBe(false);
  });
});

describe("failed reads", () => {
  // Protects: one failed request does not break every later tool call of the review.
  it("retries a transient failure, and forgets a failure once the read succeeds", async () => {
    const gh = bigRepo();
    const tree = gh.getTree.bind(gh);
    let failures = 1;
    gh.getTree = async (r, s) =>
      failures-- > 0 ? Promise.reject(new Error("502 Bad Gateway")) : tree(r, s);
    const { t, call } = tools(gh);
    expect((await call("read_file", { path: DEEP })).isError).toBeUndefined();
    expect(t.hasUnreadable()).toBe(false);

    failures = 2;
    const again = tools(gh);
    expect((await again.call("read_file", { path: DEEP })).isError).toBe(true);
    expect(again.t.hasUnreadable()).toBe(true);
    expect((await again.call("read_file", { path: DEEP })).isError).toBeUndefined();
    expect(again.t.hasUnreadable()).toBe(false);
  });

  // Protects: a limit that is used up is not hammered with an immediate second try.
  it("does not retry a rate limit right away", async () => {
    const gh = bigRepo();
    let calls = 0;
    gh.getTree = async () => {
      calls++;
      throw rateLimited();
    };
    const { t, call } = tools(gh);
    await call("list_files", {});
    expect(calls).toBe(1);
    expect(t.hasUnreadable()).toBe(true);
  });

  // Protects: a missing path is an answer, not a failed read; a listed file GitHub does not
  // deliver is a failed read, not a missing path.
  it("tells a missing file from an unreadable one", async () => {
    const gh = bigRepo();
    const { t, call } = tools(gh);
    expect((await call("read_file", { path: "nope.rs" })).text).toContain("No such file");
    expect(t.hasUnreadable()).toBe(false);
    gh.blobs.clear();
    expect((await call("read_file", { path: DEEP })).text).toContain("could not be read");
    expect(t.hasUnreadable()).toBe(true);
  });
});

const POLICY = `${POLICY_YAML.replace(
  "L2: { type: cascade, reviewers: [self, coderabbit], escalate_on: { min_severity: high } }",
  "L2: { type: cascade, reviewers: [self, coderabbit], escalate_on: { min_severity: high }, block_on: { min_severity: high } }",
)}\napproval: { bot: when_gate_passes }\n`;
const answer = (verdict: string, findings: unknown[] = []) => ({
  summary: "s",
  verdict,
  verdict_reason: "r",
  findings,
});
const review = (state: string, commitId: string, id = 50) => ({
  id,
  userLogin: "coderabbitai[bot]",
  state,
  commitId,
  submittedAt: "2026-12-27T00:00:00Z",
  body: "review",
});

function run(o: { verdict?: string; findings?: unknown[]; readable?: boolean } = {}) {
  const gh = bigRepo();
  const pr = gh.addPr(1, [file("src/a.ts", { patch: "@@ -1 +1,2 @@\n a\n+let bug = 1;" })]);
  if (!o.readable) {
    gh.getTree = async () => Promise.reject(rateLimited());
    gh.getBlobText = async () => Promise.reject(rateLimited());
    gh.getArchive = async () => Promise.reject(rateLimited());
  }
  const handle = () =>
    handlePullRequest({
      gh,
      repo: REPO,
      number: 1,
      env: { ANTHROPIC_API_KEY: "k" },
      policyText: POLICY,
      noLlm: true,
      botLogin: gh.botLogin,
      llmFactory: () =>
        new FakeToolLlm([{ tool: "read_file", input: { path: DEEP } }], () =>
          answer(o.verdict ?? "approve", o.findings),
        ),
    });
  return { gh, pr, handle };
}

describe("a review that could not read the code", () => {
  // Protects: the regression of HardwareVisualizer #3289 and #3290, where every read failed on
  // the rate limit and the pull request was approved from the diff alone.
  it("never approves: the reviewer is unavailable and the next one is asked", async () => {
    const { gh, pr, handle } = run();
    const { decision } = await handle();
    expect(decision.steps[0]).toMatchObject({ reviewer: "self", state: "unavailable" });
    expect(decision.steps[0]).not.toHaveProperty("verdict");
    expect(decision.steps[0]?.note).toContain("did not return all of the code");
    expect(decision.steps[1]).toMatchObject({ reviewer: "coderabbit", state: "triggered" });
    expect(decision.gate.conclusion).toBe("pending");
    expect(gh.createdReviews).toHaveLength(0);
    expect(gh.commentReviews).toHaveLength(0);

    pr.reviews.push(review("COMMENTED", pr.pull.headSha));
    expect((await handle()).decision.gate.conclusion).toBe("success");
  });

  // Protects: the same pull request passes when the code can be read.
  it("approves as before when the reads succeed", async () => {
    const { gh, handle } = run({ readable: true });
    expect((await handle()).decision.gate.conclusion).toBe("success");
    expect(gh.createdReviews).toHaveLength(1);
  });

  // Protects: CodeRabbit's review of an earlier commit does not stand in for reading this one
  // (ADR 0019 carries it only next to a reviewer that read the head).
  it("waits for a maintainer when only an earlier commit was reviewed", async () => {
    const { gh, pr, handle } = run();
    pr.reviews.push(review("COMMENTED", "old1234567"));
    const { decision } = await handle();
    expect(decision.steps[1]).toMatchObject({ state: "completed", reviewedHead: "old1234567" });
    expect(decision.gate).toMatchObject({
      conclusion: "action_required",
      awaitingMaintainer: true,
      headline: "Needs maintainer approval (coderabbit did not review this commit)",
    });
    expect(gh.createdReviews).toHaveLength(0);
    expect(pr.comments.at(-1)?.body).toContain("no other review covers this commit");

    pr.reviews.push({
      ...review("APPROVED", pr.pull.headSha, 51),
      userLogin: "boss",
      submittedAt: new Date().toISOString(),
    });
    expect((await handle()).decision.gate.conclusion).toBe("success");
  });

  // Protects: what the reviewer did verify in the diff is still posted and still blocks.
  it("keeps a request for changes, and the findings of a discarded approval", async () => {
    const asked = await run({ verdict: "request_changes" }).handle();
    expect(asked.decision.steps[0]).toMatchObject({
      state: "completed",
      verdict: "request_changes",
    });

    const finding = {
      path: "src/a.ts",
      line: 2,
      severity: "high",
      title: "wrong value",
      body: "It breaks.",
      evidence: "let bug = 1;",
    };
    const { gh, pr, handle } = run({ findings: [finding] });
    pr.reviews.push(review("COMMENTED", pr.pull.headSha));
    const { decision } = await handle();
    expect(decision.steps[0]).toMatchObject({ state: "unavailable", maxSeverity: "high" });
    expect(gh.commentReviews[0]?.body).toContain("**No verdict**");
    expect(gh.commentReviews[0]?.comments).toHaveLength(1);
    expect(decision.gate.conclusion).toBe("action_required");
    expect(decision.gate.reasons.join()).toContain("self reported a high finding");
  });
});

const fallback = (extra: Partial<ReviewStep>): ReviewStep => ({
  reviewer: "coderabbit",
  role: "fallback",
  state: "completed",
  ...extra,
});

describe("unreviewedHead", () => {
  const strategy: StrategyConfig = {
    type: "review",
    reviewers: ["self"],
    fallback: "coderabbit",
    require_human: false,
  };
  const dead: ReviewStep = { reviewer: "self", role: "primary", state: "unavailable" };

  // Protects: it holds only a head nobody read, whichever way the older result got there.
  it("holds for a carried review or a bare approval, not for a review of this head", () => {
    expect(unreviewedHead(strategy, [dead, fallback({ reviewedHead: "old" })])).toBeDefined();
    expect(unreviewedHead(strategy, [dead, fallback({ approvalOnly: true })])).toBeDefined();
    expect(unreviewedHead(strategy, [dead, fallback({})])).toBeUndefined();
    const live: ReviewStep = { ...dead, state: "completed" };
    expect(unreviewedHead(strategy, [live, fallback({ reviewedHead: "old" })])).toBeUndefined();
    expect(unreviewedHead(strategy, [dead, fallback({ state: "triggered" })])).toBeUndefined();
  });

  it("does not block on an unavailable reviewer without findings", () => {
    const block_on = { min_severity: "high", change_requests: true } as const;
    expect(blockingFinding({ ...strategy, block_on }, [dead])).toBeUndefined();
  });
});
