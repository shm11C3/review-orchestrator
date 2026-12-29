import * as v from "valibot";
import { describe, expect, it } from "vitest";
import { buildReviewSystemPrompt, SelfReviewer } from "../src/adapters/self.js";
import type { RunContext } from "../src/adapters/types.js";
import { DEFAULT_MAX_TOOL_CALLS, RepositoryTools } from "../src/adapters/repository-tools.js";
import { FakeGitHub, FakeLlm, FakeToolLlm, file, prContext, REPO } from "./fakes.js";
import { fixturePolicy } from "./policy-fixture.js";
import { loadPolicy, PolicyError } from "../src/policy/load.js";
import { POLICY_YAML } from "./policy-fixture.js";

const SECRET = "SECRET_REGISTER_MAP";
const CARGO = '[package]\nname = "app"\n\n[dependencies]\nserde = "1"\nsha2 = "0.10"\n';
const DIFF = "@@ -1,2 +1,3 @@\n ctx\n+use sha2::Sha256;\n+let h = Sha256::new();";

function repo(extra: (gh: FakeGitHub) => void = () => {}) {
  const gh = new FakeGitHub();
  gh.addHeadFile("Cargo.toml", CARGO);
  gh.addHeadFile("src/lib.rs", "use sha2::Sha256;\nfn main() {}\n");
  gh.addHeadFile("docs/specs/sensors/x.md", SECRET);
  extra(gh);
  return gh;
}

function tools(gh: FakeGitHub, o: Partial<ConstructorParameters<typeof RepositoryTools>[0]> = {}) {
  const logs: string[] = [];
  const t = new RepositoryTools({
    gh,
    repo: REPO,
    headSha: "head000",
    baseSha: "base000",
    exclude: ["docs/specs/sensors/**"],
    log: (m) => logs.push(m),
    ...o,
  });
  return { t, logs, call: (name: string, input: unknown) => t.handlers[name]!(input) };
}

describe("RepositoryTools", () => {
  // Protects: the model can read what is outside the diff, at the head commit, with line numbers.
  it("lists, reads (whole or a line range) and searches files at the head commit", async () => {
    const gh = repo();
    const { call } = tools(gh);
    const listed = await call("list_files", { prefix: "" });
    expect(listed.text).toContain("Cargo.toml");
    expect(listed.text).toContain("src/lib.rs");
    expect((await call("list_files", { prefix: "src/" })).text).not.toContain("Cargo.toml");
    const part = await call("read_file", { path: "Cargo.toml", start_line: 5, end_line: 6 });
    expect(part.text).toContain("Cargo.toml lines 5-6 of 6");
    expect(part.text).toContain('6| sha2 = "0.10"');
    expect(part.text).not.toContain("[package]");
    const found = await call("search", { pattern: "sha2" });
    expect(found.text).toContain('Cargo.toml:6: sha2 = "0.10"');
    expect(found.text).toContain("src/lib.rs:1: use sha2::Sha256;");
    expect(gh.treeCalls).toEqual(["head000"]);
  });

  // Protects: what a file was before the change can be read, but is not quotable as current code.
  it("reads the base version, without exclusions leaking or counting it as evidence", async () => {
    const gh = repo((g) => {
      g.addFileAt("base000", "src/lib.rs", "fn old_main() {}\n");
      g.addFileAt("base000", "docs/specs/sensors/x.md", SECRET);
    });
    const { t, call } = tools(gh);
    const old = await call("read_file", { path: "src/lib.rs", version: "base" });
    expect(old.text).toContain("src/lib.rs on the base branch lines 1-1 of 1");
    expect(old.text).toContain("fn old_main");
    expect(t.readTexts.get("src/lib.rs")).toEqual([]);
    const hidden = await call("read_file", { path: "docs/specs/sensors/x.md", version: "base" });
    expect(hidden).toMatchObject({ isError: true });
    expect(hidden.text).toContain("No such file");
    expect(gh.treeCalls).toEqual(["base000"]);
  });

  // Protects: a wrong prefix is told apart from a search without a match, and an excluded
  // prefix answers like a missing one.
  it("says when a prefix matches no path and names what is nearby", async () => {
    const { call } = tools(repo());
    for (const name of ["search", "list_files"]) {
      const input = { pattern: "sha2", prefix: "src/core/", path_prefix: "src/core/" };
      const r = await call(name, input);
      expect(r.isError).toBe(true);
      expect(r.text).toContain('No path in the repository starts with "src/core/"');
      expect(r.text).toContain('Under "src/" there is: lib.rs');
    }
    const hidden = await call("search", { pattern: "x", path_prefix: "docs/specs/sensors/" });
    expect(hidden.text).toContain("No path in the repository starts with");
    expect(hidden.text).toContain('Under "" there is: Cargo.toml, src/');
    expect(hidden.text).not.toContain("docs/,");
  });

  // Protects: matches can be narrowed to whole names and read with their surroundings.
  it("searches whole words and returns the lines around a match, quotable together", async () => {
    const gh = repo((g) =>
      g.addHeadFile("src/w.ts", "const a = 1;\nuse(id);\nuse(idle);\nend();\nz();\nlast(id);\n"),
    );
    const { t, call } = tools(gh);
    const words = await call("search", { pattern: "id", path_prefix: "src/w", whole_word: true });
    expect(words.text).toContain("2 match(es)");
    expect(words.text).not.toContain("w.ts:3");
    const r = await call("search", {
      pattern: "use(id)",
      path_prefix: "src/w",
      context_lines: 1,
    });
    expect(r.text).toContain("src/w.ts\n1- const a = 1;\n2: use(id);\n3- use(idle);");
    expect(r.text).not.toContain("end()");
    expect(t.readTexts.get("src/w.ts")).toContain("const a = 1;\nuse(id);\nuse(idle);");
    // Windows that touch are one block, so no line is repeated.
    const joined = await call("search", { pattern: "id)", path_prefix: "src/w", context_lines: 2 });
    expect(joined.text.match(/^src\/w\.ts$/gm)).toHaveLength(1);
    expect(joined.text.match(/end\(\)/g)).toHaveLength(1);
  });

  // Protects: the tree is listed once per run, however many tools are called.
  it("loads the repository tree once", async () => {
    const gh = repo();
    const { call } = tools(gh);
    await call("list_files", {});
    await call("read_file", { path: "Cargo.toml" });
    await call("search", { pattern: "serde" });
    expect(gh.treeCalls).toHaveLength(1);
  });

  // Protects: ADR 0012 for tools. An excluded path is invisible, and answers like a missing one.
  it("never lists, reads or finds an excluded path, and does not say it exists", async () => {
    const gh = repo();
    const { call } = tools(gh);
    expect((await call("list_files", {})).text).not.toContain("docs/specs");
    expect((await call("search", { pattern: SECRET })).text).not.toContain(SECRET);
    const hidden = await call("read_file", { path: "docs/specs/sensors/x.md" });
    const missing = await call("read_file", { path: "docs/specs/sensors/nope.md" });
    expect(hidden.isError).toBe(true);
    expect(hidden.text).not.toContain(SECRET);
    expect(hidden.text.replace("x.md", "")).toBe(missing.text.replace("nope.md", ""));
  });

  // Protects: reads are blobs, so a symlink at an allowed path cannot deliver an excluded file.
  it("reads a symlink as its target path and never searches it", async () => {
    const gh = repo((g) => g.addHeadFile("src/link.md", "../docs/specs/sensors/x.md", "120000"));
    gh.files.set("head000:src/link.md", SECRET); // what following the link (contents API) would give
    const { call } = tools(gh);
    const read = await call("read_file", { path: "src/link.md" });
    expect(read.text).toContain("symbolic link");
    expect(read.text).toContain("../docs/specs/sensors/x.md");
    expect(read.text).not.toContain(SECRET);
    expect((await call("search", { pattern: "x.md" })).text).not.toContain("src/link.md");
  });

  // Protects: the budget of calls; the model is told to conclude instead of failing.
  it("answers calls over the budget with an error telling the model to conclude", async () => {
    const { call, t } = tools(repo(), { maxCalls: 2 });
    expect((await call("read_file", { path: "Cargo.toml" })).isError).toBeUndefined();
    expect((await call("list_files", {})).isError).toBeUndefined();
    const over = await call("read_file", { path: "Cargo.toml" });
    expect(over.isError).toBe(true);
    expect(over.text).toContain("tool call budget");
    expect(over.text).toContain("give your final answer now");
    expect(t.usage()).toMatchObject({ calls: 2, exhausted: true });
    expect(DEFAULT_MAX_TOOL_CALLS).toBe(20);
  });

  // Protects: the budget of bytes: output is cut to what is left, then calls are refused.
  it("cuts output to the byte budget and refuses further calls", async () => {
    const gh = repo((g) =>
      g.addHeadFile("big.txt", Array.from({ length: 200 }, (_, i) => `line ${i}`).join("\n")),
    );
    const { call, t } = tools(gh, { maxBytes: 300 });
    const first = await call("read_file", { path: "big.txt" });
    expect(first.text.length).toBeLessThanOrEqual(400);
    expect(first.text).toContain("did not fit the data budget");
    expect(first.text).not.toContain("line 150");
    const next = await call("read_file", { path: "Cargo.toml" });
    expect(next).toMatchObject({ isError: true });
    expect(next.text).toContain("data budget");
    // Only what was shown is evidence.
    expect(t.readTexts.get("big.txt")[0]).toContain("line 0");
    expect(t.readTexts.get("big.txt")[0]).not.toContain("line 150");
  });

  // Protects: bad input is an error the model can read, not an exception.
  it("rejects bad input as tool errors", async () => {
    const { call } = tools(repo());
    expect((await call("read_file", { path: 3 })).isError).toBe(true);
    expect((await call("read_file", { path: "Cargo.toml", start_line: 0 })).isError).toBe(true);
    expect((await call("read_file", { path: "Cargo.toml", start_line: 99 })).isError).toBe(true);
    expect((await call("read_file", { path: "nope" })).text).toBe("No such file: nope");
    expect((await call("search", { pattern: "" })).isError).toBe(true);
  });

  // Protects: a model-supplied pattern is never run as a regular expression, so it cannot
  // backtrack catastrophically and block the run (even if the model asks for regex).
  it("searches only for literal strings", async () => {
    const { call } = tools(repo());
    expect((await call("search", { pattern: 'sha2 = "0.1.' })).text).toContain("0 match(es)");
    expect((await call("search", { pattern: "(a|aa)+$", regex: true })).text).toContain(
      "0 match(es)",
    );
    expect((await call("search", { pattern: "SERDE", ignore_case: true })).text).toContain(
      "Cargo.toml:5",
    );
    expect((await call("search", { pattern: "sha2", path_prefix: "src/" })).text).not.toContain(
      "Cargo.toml",
    );
  });

  // Protects: a truncated repository listing never yields a false "absent" — the exact kind
  // of false positive these tools exist to prevent.
  it("does not assert absence when GitHub truncated the listing", async () => {
    const gh = repo((g) => {
      g.treeTruncated = true;
    });
    const { call } = tools(gh);
    const read = await call("read_file", { path: "missing/Cargo.toml" });
    expect(read.text).toContain("may still exist");
    expect(read.text).not.toContain("No such file");
    expect((await call("search", { pattern: "no-such-text" })).text).toContain(
      "no match is not evidence of absence",
    );
  });

  // Protects: the log names what was read, never the contents.
  it("logs the tool and the path, not the contents", async () => {
    const { call, logs } = tools(repo());
    await call("read_file", { path: "Cargo.toml" });
    await call("search", { pattern: "sha2" });
    expect(logs.join("\n")).toContain("read_file: Cargo.toml");
    expect(logs.join("\n")).not.toContain("0.10");
    expect(logs.join("\n")).not.toContain("sha2");
  });

  it("tells the model when GitHub truncated the listing", async () => {
    const gh = repo();
    gh.treeTruncated = true;
    expect((await tools(gh).call("list_files", {})).text).toContain("not complete");
  });
});

function review(
  gh: FakeGitHub,
  llm: FakeLlm,
  options: ConstructorParameters<typeof SelfReviewer>[4],
) {
  const files = [file("src/lib.rs", { patch: DIFF })];
  gh.addPr(1, files);
  const logs: string[] = [];
  const rc: RunContext = {
    gh,
    repo: REPO,
    ctx: prContext(files),
    policy: fixturePolicy().policy,
    env: {},
    dryRun: false,
    now: () => new Date("2026-12-12T00:00:00Z"),
    debounce: async () => "ready",
    log: (m) => logs.push(m),
  };
  return {
    rc,
    logs,
    reviewer: new SelfReviewer("self", llm, 50_000, ["docs/specs/sensors/**"], options),
  };
}

const finding = (extra: Record<string, unknown>) => ({
  path: "src/lib.rs",
  line: 2,
  severity: "high",
  title: "sha2 is not declared",
  body: "The crate is not in Cargo.toml.",
  evidence: "use sha2::Sha256;",
  ...extra,
});
const answer = (findings: unknown[], verdict = "approve") => ({
  summary: "s",
  verdict,
  verdict_reason: "r",
  findings,
});

describe("SelfReviewer with repository tools", () => {
  // Protects: the issue's regression. The dependency is declared outside the diff; the model
  // looks it up and reports nothing, instead of guessing "not declared".
  it("lets the model check a manifest outside the diff, so no 'not declared' finding is posted", async () => {
    const gh = repo();
    const llm = new FakeToolLlm(
      [{ tool: "search", input: { pattern: "sha2", path_prefix: "Cargo" } }],
      (results) => answer(results[0]?.text.includes('sha2 = "0.10"') ? [] : [finding({})]),
    );
    const { rc, reviewer } = review(gh, llm, { tools: { repository: true } });
    const step = await reviewer.trigger(rc);
    expect(step).toMatchObject({ state: "completed", findingsCount: 0, verdict: "approve" });
    expect(step.note).toContain("repository tools: 1 call(s)");
    expect(llm.toolRequests[0]?.tools.map((t) => t.name)).toEqual([
      "list_files",
      "read_file",
      "search",
    ]);
    expect(llm.toolRequests[0]?.budget.maxTurns).toBeGreaterThan(DEFAULT_MAX_TOOL_CALLS);
    expect(llm.calls[0]?.system).toContain("needs a\ntool check first");
  });

  // Protects: text read through tools is an evidence source, and only text actually read.
  it("keeps a finding that quotes a file the model read, and drops one that quotes a file it did not", async () => {
    const gh = new FakeGitHub();
    gh.addHeadFile("Cargo.toml", '[dependencies]\nserde = "1"\n');
    const llm = new FakeToolLlm([{ tool: "read_file", input: { path: "Cargo.toml" } }], () =>
      answer([
        finding({ title: "read", evidence: 'serde = "1"', evidence_path: "Cargo.toml" }),
        finding({ title: "never read", evidence: 'sha2 = "0.10"', evidence_path: "Other.toml" }),
      ]),
    );
    const { rc, reviewer } = review(gh, llm, { tools: { repository: true } });
    const step = await reviewer.trigger(rc);
    expect(step.findingsCount).toBe(1);
    expect(step.note).toContain("1 with evidence not found");
    expect(JSON.stringify(gh.commentReviews[0])).toContain("read");
  });

  // Protects: no tool is offered unless the policy and the client both allow it.
  it("uses plain generateJson when tools are off, or the client has no tool loop", async () => {
    const off = new FakeToolLlm([], () => answer([]));
    const plainCalls: unknown[] = [];
    off.generateJson = async (req) => {
      plainCalls.push(req);
      return v.parse(req.schema, answer([]));
    };
    const a = review(repo(), off, { tools: { repository: false } });
    await a.reviewer.trigger(a.rc);
    expect(off.toolRequests).toHaveLength(0);
    expect(plainCalls).toHaveLength(1);

    const plain = new FakeLlm({ review: answer([]) });
    const b = review(repo(), plain, { tools: { repository: true } });
    const step = await b.reviewer.trigger(b.rc);
    expect(step.state).toBe("completed");
    expect(step.note ?? "").not.toContain("repository tools");
    expect(plain.calls[0]?.system).toContain("cannot\nbe verified");
    expect(plain.calls[0]?.system).not.toContain("list_files");
  });

  // Protects: excluded paths reach neither the tools nor the model through them.
  it("never returns an excluded file through a tool during a review", async () => {
    const llm = new FakeToolLlm(
      [
        { tool: "read_file", input: { path: "docs/specs/sensors/x.md" } },
        { tool: "search", input: { pattern: SECRET } },
        { tool: "list_files", input: {} },
      ],
      () => answer([]),
    );
    const { rc, reviewer } = review(repo(), llm, { tools: { repository: true } });
    await reviewer.trigger(rc);
    expect(llm.results.map((r) => r.text).join("\n")).not.toContain(SECRET);
    expect(llm.results[2]?.text).not.toContain("docs/specs");
  });

  // Protects: the policy's max_calls reaches the budget the model is told about and the loop cap.
  it("applies max_calls to the budget, the prompt and the loop cap", async () => {
    const llm = new FakeToolLlm(
      Array.from({ length: 4 }, () => ({ tool: "list_files", input: {} })),
      () => answer([]),
    );
    const { rc, reviewer } = review(repo(), llm, { tools: { repository: true, maxCalls: 3 } });
    const step = await reviewer.trigger(rc);
    expect(llm.results.filter((r) => r.isError)).toHaveLength(1);
    expect(llm.calls[0]?.system).toContain("at most 3 tool calls");
    expect(llm.toolRequests[0]?.budget.maxTurns).toBe(7);
    expect(step.note).toContain("repository tools: 3 call(s)");
    expect(step.note).toContain("budget used up");
  });

  // Protects: a failing tool loop is an unavailable reviewer, like any LLM failure.
  it("reports the reviewer unavailable when the tool loop fails", async () => {
    const llm = new FakeToolLlm([], () => {
      throw new Error("the model did not finish");
    });
    const { rc, reviewer } = review(repo(), llm, { tools: { repository: true } });
    expect(await reviewer.trigger(rc)).toMatchObject({ state: "unavailable" });
  });
});

describe("buildReviewSystemPrompt: tools", () => {
  it("tells the model a claim outside the diff needs a tool check, and without tools forbids such claims", () => {
    expect(buildReviewSystemPrompt([], { tools: { maxCalls: 7 } })).toContain(
      "at most 7 tool calls",
    );
    expect(buildReviewSystemPrompt([])).toContain("do not report them");
  });
});

const withSelf = (extra: string) =>
  POLICY_YAML.replace("    model: claude-opus-5-5\n", `    model: claude-opus-5-5\n${extra}`);

describe("policy: reviewer tools", () => {
  it("defaults to no tools block (the code defaults repository to true) and accepts overrides", () => {
    expect(fixturePolicy().policy.reviewers.self).not.toHaveProperty("tools");
    const { policy } = loadPolicy(withSelf("    tools: { max_calls: 5 }\n"), {});
    expect(policy.reviewers.self).toMatchObject({ tools: { repository: true, max_calls: 5 } });
    const off = loadPolicy(withSelf("    tools: { repository: false }\n"), {}).policy;
    expect(off.reviewers.self).toMatchObject({ tools: { repository: false, max_calls: 20 } });
  });

  it.each([
    ["an unknown tools key", "    tools: { shell: true }\n"],
    ["a non-boolean repository", '    tools: { repository: "yes" }\n'],
    ["a zero max_calls", "    tools: { max_calls: 0 }\n"],
  ])("rejects %s", (_n, extra) => {
    expect(() => loadPolicy(withSelf(extra), {})).toThrow(PolicyError);
  });
});
