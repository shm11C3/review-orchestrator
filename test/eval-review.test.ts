import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SelfReviewer, type SelfReviewOptions } from "../src/adapters/self.js";
import { type EvalCase, parseCases } from "../src/eval/cases.js";
import { renderEvaluation } from "../src/eval/report.js";
import { type EvalSource, runEvaluation } from "../src/eval/run.js";
import { loadPolicy } from "../src/policy/load.js";
import { FakeLlm, FakeToolLlm, file } from "./fakes.js";
import { fixturePolicy } from "./policy-fixture.js";

const SHA = (c: string) => c.repeat(40);
const CASE: EvalCase = {
  id: "c1",
  repo: "acme/app",
  pr: 7,
  title: "Change",
  base: SHA("a"),
  head: SHA("b"),
  expected: [
    { id: "c1-1", path: "src/a.ts", problem: "Stale value", cause: "behaviour" },
    { id: "c1-2", path: "src/a.ts", problem: "No retry", cause: "rules" },
  ],
};
const CLEAN: EvalCase = { ...CASE, id: "c2", expected: [] };
const finding = (title: string) => ({
  path: "src/a.ts",
  line: 1,
  severity: "low",
  title,
  body: "It breaks.",
  evidence: "let x = 1;",
});
const answer = (...titles: string[]) => ({
  summary: "",
  verdict: titles.length ? "request_changes" : "approve",
  verdict_reason: "",
  findings: titles.map(finding),
});

const source: EvalSource = {
  compareFiles: async () => ({
    files: [file("src/a.ts", { patch: "@@ -0,0 +1 @@\n+let x = 1;" })],
    truncated: false,
  }),
  getTree: async () => ({ entries: [], truncated: false }),
  getBlobText: async () => null,
  getArchive: async () => Promise.reject(new Error("no archive")),
  listCommits: async () => [
    { sha: SHA("b"), authorLogin: null, verified: false, message: "fix: the why" },
  ],
};

const withBlob = (path: string, blobSha: string) => ({
  ...file(path, { patch: `@@ -0,0 +1 @@\n+${path} ${blobSha}` }),
  blobSha,
});

function evaluate(
  cases: EvalCase[],
  review: unknown,
  judge: FakeLlm,
  runs = 1,
  options: SelfReviewOptions = {},
) {
  const compared: string[] = [];
  const recording: EvalSource = {
    ...source,
    compareFiles: async (r, base, head) => {
      compared.push(`${base}...${head}`);
      return source.compareFiles(r, base, head);
    },
  };
  const llm = new FakeLlm({ review });
  return runEvaluation({
    cases,
    reviewers: ["one"],
    modelsFor: async () => ({
      reviewers: new Map([["one", new SelfReviewer("one", llm, 10_000, [], options)]]),
      judge,
    }),
    policy: fixturePolicy().policy,
    source: recording,
    runs,
    concurrency: 2,
    log: () => {},
  }).then((records) => ({ records, llm, compared }));
}

describe("runEvaluation", () => {
  it("reviews the case's commits and records which known problems were reported", async () => {
    const judge = new FakeLlm({ eval_judge: { matches: [{ problem: 1, finding: 2 }] } });
    const { records, compared, llm } = await evaluate([CASE], answer("Other", "Stale"), judge, 2);
    expect(records).toHaveLength(2);
    expect(records[0]?.expected).toEqual([
      { id: "c1-1", cause: "behaviour", finding: 1 },
      { id: "c1-2", cause: "rules", finding: null },
    ]);
    expect(compared).toEqual([`${SHA("a")}...${SHA("b")}`]);
    // The reviewer must not see the answers.
    expect(llm.calls[0]?.user).not.toContain("Stale value");
  });

  // Protects: the description and the commits reach a reviewer that checks the intent.
  it("gives the case's description and commit messages", async () => {
    const review = { ...answer(), intent_checks: [] };
    const c = { ...CLEAN, body: "Keeps the order." };
    const { llm } = await evaluate([c], review, new FakeLlm({}), 1, { intent: true });
    expect(llm.calls[0]?.user).toContain("Keeps the order.");
    expect(llm.calls[0]?.user).toContain("fix: the why");
  });

  // Protects: `previous` says what the reviewer read before, for `changedFilesOnly`, and
  // nothing about findings.
  it("marks the files that did not change since the previous head", async () => {
    const files = {
      [SHA("b")]: [withBlob("src/a.ts", "1"), withBlob("src/b.ts", "2")],
      [SHA("c")]: [withBlob("src/a.ts", "1"), withBlob("src/b.ts", "0")],
    };
    const llm = new FakeToolLlm([], () => answer());
    const options = { changedFilesOnly: true, tools: { repository: true } };
    const [record] = await runEvaluation({
      cases: [{ ...CLEAN, previous: SHA("c") }],
      reviewers: ["one"],
      modelsFor: async () => ({
        reviewers: new Map([["one", new SelfReviewer("one", llm, 10_000, [], options)]]),
        judge: new FakeLlm({}),
      }),
      policy: fixturePolicy().policy,
      source: {
        ...source,
        compareFiles: async (_r, _base, head) => ({ files: files[head] ?? [], truncated: false }),
      },
      runs: 1,
      concurrency: 1,
      log: () => {},
    });
    expect(record?.notes).toContain("1 file(s) unchanged since the last review");
    expect(llm.calls[0]?.user).toContain("+src/b.ts 2");
    expect(llm.calls[0]?.user).not.toContain("+src/a.ts 1");
  });

  // Protects: a run that could not see `previous` would measure the wrong setup.
  it("records an error when the previous head cannot be read", async () => {
    const [record] = await runEvaluation({
      cases: [{ ...CLEAN, previous: SHA("c") }],
      reviewers: ["one"],
      modelsFor: async () => ({
        reviewers: new Map([
          ["one", new SelfReviewer("one", new FakeLlm({ review: answer() }), 100)],
        ]),
        judge: new FakeLlm({}),
      }),
      policy: fixturePolicy().policy,
      source: {
        ...source,
        compareFiles: async (r, base, head) => {
          if (head === SHA("c")) throw new Error("no merge base");
          return source.compareFiles(r, base, head);
        },
      },
      runs: 1,
      concurrency: 1,
      log: () => {},
    });
    expect(record?.error).toBe("no merge base");
  });

  // Protects: a judge that invents numbers cannot raise the score.
  it("ignores matches that name no problem or finding", async () => {
    const judge = new FakeLlm({
      eval_judge: {
        matches: [
          { problem: 9, finding: 1 },
          { problem: 1, finding: 9 },
        ],
      },
    });
    const { records } = await evaluate([CASE], answer("Other"), judge);
    expect(records[0]?.expected.every((e) => e.finding === null)).toBe(true);
  });

  it("does not call the judge without findings or without known problems", async () => {
    const judge = new FakeLlm({});
    await evaluate([CASE], answer(), judge);
    await evaluate([CLEAN], answer("Other"), judge);
    expect(judge.calls).toHaveLength(0);
  });

  // Protects: a failed run must not read as a review that missed everything.
  it("records a failure and keeps it out of the rates", async () => {
    const { records } = await evaluate([CASE], new Error("overloaded"), new FakeLlm({}));
    expect(records[0]).toMatchObject({ error: "overloaded", expected: [] });
    const text = renderEvaluation(records);
    expect(text).toContain("| Runs finished | 0 |");
    expect(text).toContain("| Runs failed | 1 |");
    expect(text).toContain("| **Known problems reported** | - (0/0) |");
  });
});

describe("renderEvaluation", () => {
  it("reports known problems by cause and the other findings", async () => {
    const judge = new FakeLlm({ eval_judge: { matches: [{ problem: 1, finding: 2 }] } });
    const { records } = await evaluate([CASE, CLEAN], answer("Other", "Stale"), judge);
    const text = renderEvaluation(records);
    expect(text).toContain("| **Known problems reported** | 50% (1/2) |");
    expect(text).toContain("| – behaviour | 100% (1/1) |");
    expect(text).toContain("| Other findings per run, cases with known problems | 1.0 |");
    expect(text).toContain("| Findings per run, cases without | 2.0 |");
    expect(text).toContain("| Request changes, cases without | 100% |");
  });

  // Protects: an approval without the code it asked for is not a clean result (ADR 0021).
  it("counts a run without a verdict apart from approvals", () => {
    const run = { case: "c", reviewer: "one", run: 1, findings: [], expected: [], notes: [] };
    const partly = "the diff of 1 file(s) was not read in full: `a`";
    const text = renderEvaluation([
      { ...run, seconds: 10 },
      { ...run, verdict: "request_changes", notes: [partly], seconds: 20 },
    ]);
    expect(text).toContain("| Diff not read in full | 1 |");
    expect(text).toContain("| Seconds per run | 15.0 |");
    expect(text).toContain("| No verdict (code could not be read) | 1 |");
    expect(text).toContain("| Request changes, cases without | 100% |");
  });
});

describe("case files", () => {
  it("rejects a bad line with its number", () => {
    expect(() => parseCases(`${JSON.stringify(CASE)}\n{`)).toThrow("line 2");
    expect(() => parseCases(JSON.stringify({ ...CASE, head: "abc" }))).toThrow("full commit SHA");
    expect(() => parseCases(`${JSON.stringify(CASE)}\n${JSON.stringify(CASE)}`)).toThrow(
      "duplicate id",
    );
  });

  it("the committed cases and policy load", () => {
    const cases = parseCases(readFileSync("eval/hardware-visualizer.jsonl", "utf8"));
    expect(cases.flatMap((c) => c.expected)).toHaveLength(28);
    expect(cases.filter((c) => c.expected.length === 0)).toHaveLength(12);
    const later = parseCases(readFileSync("eval/hardware-visualizer-later-pushes.jsonl", "utf8"));
    expect(later.flatMap((c) => c.expected)).toHaveLength(20);
    expect(later.filter((c) => c.expected.length === 0)).toHaveLength(7);
    const { policy } = loadPolicy(readFileSync("eval/policy.yaml", "utf8"), {});
    expect(policy.reviewers.both).toMatchObject({ passes: "two_stage" });
  });
});
