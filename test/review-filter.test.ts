import { describe, expect, it } from "vitest";
import {
  asksAuthorToVerify,
  describeDropped,
  filterFindings,
  type RawFinding,
} from "../src/adapters/review-filter.js";
import { buildReviewSystemPrompt, SelfReviewer } from "../src/adapters/self.js";
import type { RunContext } from "../src/adapters/types.js";
import { FakeGitHub, FakeLlm, file, prContext, REPO } from "./fakes.js";
import { fixturePolicy } from "./policy-fixture.js";

const PATCH = "@@ -1,2 +1,3 @@\n ctx\n-old_call(x)\n+let total =   a\n+  .plus(b);";
const files = [file("src/a.ts", { patch: PATCH })];
const none = { get: () => [] as string[] };

const finding = (extra: Partial<RawFinding> = {}): RawFinding => ({
  path: "src/a.ts",
  line: 2,
  severity: "high",
  title: "Overflow in total",
  body: "The sum is not checked.",
  evidence: "let total = a\n.plus(b);",
  ...extra,
});

describe("filterFindings", () => {
  // Protects: a finding must quote what the model saw; whitespace and diff markers in the
  // quote do not matter, so a correct quote is never lost to formatting.
  it("keeps a finding whose quoted lines are in the diff of its file, ignoring whitespace and markers", () => {
    for (const evidence of [
      "let total = a\n.plus(b);",
      "+let total = a\n+.plus(b);",
      "let total =   a\n  .plus(b);",
      "-old_call(x)",
    ]) {
      const r = filterFindings([finding({ evidence })], files, none);
      expect(r.kept).toHaveLength(1);
      expect(r.kept[0]).not.toHaveProperty("evidence");
    }
  });

  // Protects: a multi-line quote that spans a replacement matches the version it came
  // from (new side or old side), so legitimate evidence is not lost.
  it("matches a multi-line quote against each side of a replacement", () => {
    const patch = "@@ -1,3 +1,3 @@\n function f() {\n-return safe();\n+return unsafe();\n }";
    const fs = [file("src/f.ts", { patch })];
    for (const evidence of [
      "function f() {\nreturn unsafe();\n}",
      "function f() {\nreturn safe();\n}",
    ]) {
      const r = filterFindings([finding({ path: "src/f.ts", evidence })], fs, none);
      expect(r.kept).toHaveLength(1);
    }
  });

  // Protects: no evidence, no comment (the evaluation's guesses had none to give).
  it("drops a finding with empty, whitespace-only or too short evidence", () => {
    const r = filterFindings(
      [finding({ evidence: "" }), finding({ evidence: " \n " }), finding({ evidence: "a" })],
      files,
      none,
    );
    expect(r.kept).toEqual([]);
    expect(r.dropped).toMatchObject({ no_evidence: 2, evidence_not_found: 1 });
  });

  // Protects: an invented quote is a guess about code that is not there.
  it("drops a finding whose quote is not in the diff of its file", () => {
    const r = filterFindings([finding({ evidence: "let total = a.plus(c);" })], files, none);
    expect(r.kept).toEqual([]);
    expect(r.dropped.evidence_not_found).toBe(1);
  });

  // Protects: a quote from another changed file does not vouch for this file unless
  // the finding names that file as its evidence source.
  it("takes evidence from another changed file only through evidence_path", () => {
    const two = [...files, file("src/b.ts", { patch: "@@ -1 +1 @@\n+only_in_b()" })];
    const f = finding({ evidence: "only_in_b()" });
    expect(filterFindings([f], two, none).kept).toEqual([]);
    expect(filterFindings([{ ...f, evidencePath: "src/b.ts" }], two, none).kept).toHaveLength(1);
  });

  // Protects: text the reviewer read with its tools counts, but only from the path it names.
  it("accepts a quote from a text the reviewer read, only for the path it came from", () => {
    const read = { get: (p: string) => (p === "Cargo.toml" ? ['serde = "1"\nsha2 = "0.10"'] : []) };
    const f = finding({ evidence: 'sha2 = "0.10"', evidencePath: "Cargo.toml" });
    expect(filterFindings([f], files, read).kept).toHaveLength(1);
    expect(filterFindings([{ ...f, evidencePath: "Other.toml" }], files, read).kept).toEqual([]);
  });

  // Protects: withheld files are never a source, even if a patch happens to be at hand.
  it("does not accept evidence from a withheld path", () => {
    const r = filterFindings([finding()], files, none, new Set(["src/a.ts"]));
    expect(r.kept).toEqual([]);
  });

  // Protects: info is not a finding.
  it("drops info-level findings", () => {
    const r = filterFindings([finding({ severity: "info" })], files, none);
    expect(r.kept).toEqual([]);
    expect(r.dropped.info).toBe(1);
  });

  // Protects: the evaluation's 5 "confirm/verify" findings were all false positives.
  it.each([
    ["Confirm that sha2 is declared", "It is used in the diff."],
    ["Dependency", "Please verify that the crate is in Cargo.toml."],
    ["Dependency", "Used here. Make sure it is declared."],
    ["Retry", "Consider checking whether the caller retries."],
    ["Retry", "The author should double-check the timeout."],
    ["Retry", "Caller drops the error.\n- Verify the flag is set."],
  ])("drops a finding that hands the check to the author: %s / %s", (title, body) => {
    const r = filterFindings([finding({ title, body })], files, none);
    expect(r.kept).toEqual([]);
    expect(r.dropped.asks_author_to_verify).toBe(1);
  });

  // Protects: findings about code that merely mention verifying are kept.
  it.each([
    ["Token is never verified", "The signature check was removed, so any token is accepted."],
    ["Unverified input", "The handler fails to verify the length before copying."],
    ["Overflow", "total can wrap, so callers must ensure the inputs are small."],
  ])("keeps a finding about code: %s", (title, body) => {
    expect(asksAuthorToVerify({ title, body })).toBe(false);
  });

  it("counts every reason in the note and says nothing when nothing was dropped", () => {
    expect(
      describeDropped({ no_evidence: 0, evidence_not_found: 0, asks_author_to_verify: 0, info: 0 }),
    ).toBeUndefined();
    expect(
      describeDropped({ no_evidence: 1, evidence_not_found: 2, asks_author_to_verify: 3, info: 4 }),
    ).toBe(
      "dropped findings: 1 without evidence, 2 with evidence not found in the diff, 3 asking the author to verify, 4 info-level",
    );
  });
});

describe("buildReviewSystemPrompt: verified findings", () => {
  // Protects: the contract the filter relies on is stated to the model.
  it("requires quoted evidence, forbids asking the author to confirm, and defines severities", () => {
    const p = buildReviewSystemPrompt();
    expect(p).toContain('"evidence"');
    expect(p).toContain("Never ask the author to confirm");
    expect(p).toContain("pre-existing issues");
    expect(p).toContain("critical or high: wrong behavior, data loss, a security hole");
    expect(p).toContain('Do not use "info"');
    expect(p).not.toMatch(/diff-only/i);
  });
});

function run() {
  const gh = new FakeGitHub();
  gh.addPr(1, files);
  const rc: RunContext = {
    gh,
    repo: REPO,
    ctx: prContext(files),
    policy: fixturePolicy().policy,
    env: {},
    dryRun: false,
    now: () => new Date("2026-12-12T00:00:00Z"),
    debounce: async () => "ready",
    log: () => {},
  };
  return { gh, rc };
}

const wire = (f: Record<string, unknown>) => ({
  path: "src/a.ts",
  line: 2,
  severity: "high",
  title: "t",
  body: "b",
  evidence: "let total = a\n.plus(b);",
  ...f,
});

describe("SelfReviewer: verified findings", () => {
  // Protects: the post-filter runs before anything is posted or counted.
  it("posts and counts only findings with evidence, and records what was dropped", async () => {
    const { gh, rc } = run();
    const llm = new FakeLlm({
      review: {
        summary: "s",
        verdict: "approve",
        verdict_reason: "fine",
        findings: [
          wire({ title: "real" }),
          wire({ title: "no quote", evidence: "" }),
          wire({ title: "Confirm x is declared" }),
          wire({ title: "wrong quote", evidence: "nothing like this" }),
        ],
      },
    });
    const step = await new SelfReviewer("self", llm, 50_000).trigger(rc);
    expect(step).toMatchObject({ state: "completed", findingsCount: 1, maxSeverity: "high" });
    expect(step.note).toBe(
      "dropped findings: 1 without evidence, 1 with evidence not found in the diff, 1 asking the author to verify",
    );
    const body = JSON.stringify(gh.commentReviews[0]);
    expect(body).toContain("real");
    expect(body).not.toContain("no quote");
    expect(body).not.toContain("wrong quote");
  });

  // Protects: full-file context the model was shown is evidence, like text read with tools.
  it("accepts evidence quoted from supplied full-file context", async () => {
    const { gh, rc } = run();
    rc.ctx.files = rc.ctx.files.map((f) => ({ ...f, blobSha: "blob-a" }));
    gh.blobs.set("blob-a", "const LIMIT = 10;\nlet total = a.plus(b);\n");
    const llm = new FakeLlm({
      review: {
        summary: "s",
        verdict: "request_changes",
        verdict_reason: "overflow",
        findings: [wire({ title: "limit ignored", evidence: "const LIMIT = 10;" })],
      },
    });
    const step = await new SelfReviewer("self", llm, 50_000, [], { fullFiles: true }).trigger(rc);
    expect(step).toMatchObject({ state: "completed", findingsCount: 1 });
  });

  // Protects: ADR 0017: the verdict is the model's, not recomputed from what survived.
  it("keeps request_changes as the model gave it when every finding was dropped", async () => {
    const { rc } = run();
    const llm = new FakeLlm({
      review: {
        summary: "s",
        verdict: "request_changes",
        verdict_reason: "unchecked sum",
        findings: [wire({ evidence: "" })],
      },
    });
    const step = await new SelfReviewer("self", llm, 50_000).trigger(rc);
    expect(step).toMatchObject({
      state: "completed",
      findingsCount: 0,
      verdict: "request_changes",
      verdictReason: "unchecked sum",
    });
  });

  // Protects: an answer without the evidence field is a malformed review, not a pass.
  it("treats a response with no evidence field as unavailable", async () => {
    const { rc } = run();
    const { evidence: _e, ...noEvidence } = wire({});
    const llm = new FakeLlm({
      review: { summary: "s", verdict: "approve", verdict_reason: "", findings: [noEvidence] },
    });
    expect((await new SelfReviewer("self", llm, 50_000).trigger(rc)).state).toBe("unavailable");
  });
});
