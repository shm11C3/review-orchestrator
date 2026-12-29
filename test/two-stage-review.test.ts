import { describe, expect, it } from "vitest";
import { RepositoryTools } from "../src/adapters/repository-tools.js";
import { SelfReviewer } from "../src/adapters/self.js";
import type { RunContext } from "../src/adapters/types.js";
import { FakeGitHub, FakeLlm, FakeToolLlm, file, prContext, REPO } from "./fakes.js";
import { fixturePolicy } from "./policy-fixture.js";

const CANDIDATES = {
  candidates: [
    { path: "src/a.ts", line: 1, claim: "Stale response wins", scenario: "Two loads overlap" },
  ],
};
const REVIEW = {
  summary: "One problem.",
  verdict: "request_changes",
  verdict_reason: "stale",
  findings: [
    {
      path: "src/a.ts",
      line: 1,
      severity: "medium",
      title: "Stale response",
      body: "The older load overwrites the newer one.",
      evidence: "setState(await load())",
    },
  ],
};
const PATCH = "@@ -0,0 +1 @@\n+setState(await load())";
const USAGE = {
  inputTokens: 10,
  outputTokens: 1,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  calls: 1,
};

function run(gh = new FakeGitHub()): RunContext {
  gh.addPr(1, [file("src/a.ts", { patch: PATCH })]);
  return {
    gh,
    repo: REPO,
    ctx: prContext([file("src/a.ts", { patch: PATCH })]),
    policy: fixturePolicy().policy,
    env: {},
    dryRun: false,
    now: () => new Date(0),
    debounce: async () => "ready",
    log: () => {},
  };
}

const reviewer = (llm: FakeLlm) => new SelfReviewer("self", llm, 10_000, [], { twoStage: true });

describe("two-stage review", () => {
  // Protects: the first pass is broad and only feeds the second, which keeps the evidence rules.
  it("hands the candidates to the second pass, fenced, and reports what that pass verified", async () => {
    const llm = new FakeLlm({ review_candidates: CANDIDATES, review: REVIEW });
    llm.usage = USAGE;
    const step = await reviewer(llm).trigger(run());
    const [first, second] = llm.calls;
    expect(llm.calls.map((c) => c.schemaName)).toEqual(["review_candidates", "review"]);
    expect(first?.system).toContain("coverage matters more than precision");
    expect(second?.system).toContain("Precision matters more than coverage");
    expect(second?.system).toContain('<untrusted kind="candidates">');
    expect(second?.user).toContain("Stale response wins");
    expect(step).toMatchObject({ state: "completed", findingsCount: 1, usage: { calls: 2 } });
    expect(step.note).toContain("first pass: 1 candidate(s)");
  });

  // Protects: a candidate the second pass did not confirm is never posted.
  it("posts nothing for a candidate that was not confirmed", async () => {
    const none = { ...REVIEW, verdict: "approve", findings: [] };
    const step = await reviewer(
      new FakeLlm({ review_candidates: CANDIDATES, review: none }),
    ).trigger(run());
    expect(step).toMatchObject({ findingsCount: 0, verdict: "approve" });
  });

  it("still reviews in full when the first pass lists nothing or fails", async () => {
    for (const [first, note] of [
      [{ candidates: [] }, "first pass: 0 candidate(s)"],
      [new Error("overloaded"), "first pass failed, reviewed in a single pass"],
    ] as const) {
      const llm = new FakeLlm({ review_candidates: first, review: REVIEW });
      const step = await reviewer(llm).trigger(run());
      expect(step).toMatchObject({ state: "completed", findingsCount: 1 });
      expect(step.note).toContain(note);
      expect(llm.calls[1]?.system).not.toContain('kind="candidates"');
    }
  });

  it("is unavailable when the second pass fails", async () => {
    const llm = new FakeLlm({ review_candidates: CANDIDATES, review: new Error("overloaded") });
    expect(await reviewer(llm).trigger(run())).toMatchObject({ state: "unavailable" });
  });

  it("makes one call without two_stage", async () => {
    const llm = new FakeLlm({ review: REVIEW });
    await new SelfReviewer("self", llm, 10_000).trigger(run());
    expect(llm.calls.map((c) => c.schemaName)).toEqual(["review"]);
  });

  // Protects: a first pass that used up its budget must not leave the verification blind.
  it("gives each pass its own tool budget and counts both", async () => {
    const gh = new FakeGitHub();
    gh.addHeadFile("src/b.ts", "export const b = 1;\n");
    let answers = 0;
    const llm = new FakeToolLlm([{ tool: "read_file", input: { path: "src/b.ts" } }], () =>
      answers++ === 0 ? CANDIDATES : REVIEW,
    );
    const r = new SelfReviewer("self", llm, 10_000, [], {
      twoStage: true,
      tools: { repository: true, maxCalls: 1 },
    });
    const step = await r.trigger(run(gh));
    expect(llm.results.map((x) => x.isError)).toEqual([undefined, undefined]);
    expect(step.note).toContain("repository tools: 2 call(s)");
  });

  it("keeps an exhausted first pass visible in the usage", async () => {
    const gh = new FakeGitHub();
    gh.addHeadFile("a.txt", "a\n");
    const t = new RepositoryTools({
      gh,
      repo: REPO,
      headSha: "h",
      baseSha: "base000",
      exclude: [],
      maxCalls: 1,
    });
    await t.handlers.read_file?.({ path: "a.txt" });
    await t.handlers.read_file?.({ path: "a.txt" });
    t.startNextPass();
    expect((await t.handlers.read_file?.({ path: "a.txt" }))?.isError).toBeUndefined();
    expect(t.usage()).toMatchObject({ calls: 2, exhausted: true });
    expect(gh.treeCalls).toHaveLength(1);
  });

  // Protects: ADR 0021 for both passes. The verification may never ask again for the file the
  // first pass could not read.
  it("does not count an approval when the first pass could not read something", async () => {
    const gh = new FakeGitHub();
    gh.addHeadFile("src/b.ts", "export const b = 1;\n");
    gh.getBlobText = async () => Promise.reject(new Error("API rate limit exceeded"));
    let passes = 0;
    const llm = new FakeToolLlm([], () => {
      passes++;
      return passes === 1 ? CANDIDATES : { ...REVIEW, verdict: "approve", findings: [] };
    });
    const ask = llm.generateJsonWithTools.bind(llm);
    llm.generateJsonWithTools = async (request, tools, handlers, options) => {
      if (passes === 0) await handlers.read_file?.({ path: "src/b.ts" });
      return ask(request, tools, handlers, options);
    };
    const r = new SelfReviewer("self", llm, 10_000, [], {
      twoStage: true,
      tools: { repository: true, maxCalls: 5 },
    });
    const step = await r.trigger(run(gh));
    expect(passes).toBe(2);
    expect(step.state).toBe("unavailable");
    expect(step.verdict).toBeUndefined();
    expect(await gh.listReviews(REPO, 1)).toEqual([]);
  });
});
