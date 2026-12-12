import { describe, expect, it } from "vitest";
import {
  analyzePulls,
  classify,
  collectMergedPulls,
  defaultLevelOf,
  groupKey,
  parseGitHubRemote,
  renderSuggestion,
} from "../src/setup/suggest.js";
import { FakeGitHub } from "./fakes.js";

const repo = { owner: "acme", repo: "app" };
const file = (path: string) => ({
  path,
  status: "modified" as const,
  additions: 1,
  deletions: 0,
  changes: 1,
});

describe("groupKey", () => {
  it("is the top-level directory, the second level below a container, and null for loose files", () => {
    // Protects: monorepo packages and `src/<module>` are told apart; root files get no directory rule.
    expect(groupKey("server/main.go")).toBe("server");
    expect(groupKey("packages/ui/src/a.ts")).toBe("packages/ui");
    expect(groupKey("src/core/rules.ts")).toBe("src/core");
    expect(groupKey("src/index.ts")).toBeNull();
    expect(groupKey("README.md")).toBeNull();
  });
});

describe("classify", () => {
  it("applies the documented heuristics by directory name, else default_level", () => {
    expect(classify("tests", "L2")).toMatchObject({ heuristic: "tests", level: "L1" });
    expect(classify("packages/ui", "L2").heuristic).toBe("default");
    expect(classify("docs", "L2")).toMatchObject({ heuristic: "docs", level: "L0" });
    expect(classify(".circleci", "L2")).toMatchObject({ heuristic: "ci-release", level: "L4" });
    expect(classify("infra", "L2").level).toBe("L4");
    expect(classify("server", "L3")).toMatchObject({ heuristic: "default", level: "L3" });
  });
});

describe("analyzePulls and renderSuggestion", () => {
  const pulls = [
    { number: 3, paths: ["src/core/a.ts", "src/core/b.ts", "tests/a.test.ts", "README.md"] },
    { number: 2, paths: ["src/core/c.ts", "src/auth/login.ts", ".github/workflows/ci.yml"] },
    { number: 1, paths: ["tests/b.test.ts", "infra/main.tf"] },
  ];
  const result = analyzePulls(pulls, "L2");
  const text = renderSuggestion(result, { repo, limit: 50, defaultLevel: "L2" });

  it("counts pull requests, not files, per directory, most-changed first", () => {
    // Protects: the evidence is how many PRs touched a directory, so one huge PR cannot dominate.
    expect(result.groups.map((g) => [g.dir, g.prs, g.files])).toEqual([
      ["src/core", 2, 3],
      ["tests", 2, 2],
      [".github", 1, 1],
      ["infra", 1, 1],
      ["src/auth", 1, 1],
    ]);
    expect(result.looseFiles).toBe(1);
  });

  it("proposes the heuristic levels and leaves default-level directories commented out", () => {
    expect(text).toContain('paths: ["tests/**"]');
    expect(text).toMatch(/- name: tests\n\s+paths: \["tests\/\*\*"\]\n\s+level: L1/);
    expect(text).toMatch(/- name: infra\n\s+paths: \["infra\/\*\*"\]\n\s+level: L4\n\s+floor: L4/);
    expect(text).toMatch(/# - name: src-core/);
    expect(text).not.toMatch(/^ {2}- name: src-core/m);
    expect(text).toContain("2 of 3 PRs (67%)");
  });

  it("does not propose directories the starter rules already cover, and says so", () => {
    expect(text).not.toMatch(/- name: github/);
    expect(text).toContain("Already covered by the starter rules: .github/ (1 PRs)");
  });

  it("states that it is read-only and what the heuristics are", () => {
    expect(text).toContain("Read-only: nothing was written");
    expect(text).toContain("tests -> L1, docs -> L0, CI/release/infrastructure -> L4");
  });

  it("is a rules: block that parses as YAML when its commented lines are removed", async () => {
    // Protects: the draft can be pasted into a policy.
    const { parse } = await import("yaml");
    const doc = parse(text) as { rules: { name: string; level: string }[] };
    expect(doc.rules.map((r) => r.name)).toEqual(["tests", "infra"]);
  });
});

describe("renderSuggestion with nothing to propose", () => {
  it("still emits a list when every proposal is commented out", async () => {
    // Protects: a bare `rules:` parses as null and fails loadPolicy.
    const { parse } = await import("yaml");
    const only = analyzePulls([{ number: 1, paths: ["src/core/a.ts"] }], "L2");
    const text = renderSuggestion(only, { repo, limit: 1, defaultLevel: "L2" });
    expect((parse(text) as { rules: unknown }).rules).toEqual([]);
  });
});

describe("collectMergedPulls", () => {
  it("reads the N most recently merged pull requests and skips closed ones that were not merged", async () => {
    // Protects: only merged work is evidence of where changes happen; the call is read-only.
    // The candidates arrive in last-update order, so the sample is chosen by merge time.
    const gh = new FakeGitHub();
    gh.addPr(1, [file("a/x.ts")], { state: "closed", mergedAt: "2026-11-01T00:00:00Z" });
    gh.addPr(2, [file("b/y.ts")], { state: "closed", mergedAt: null });
    gh.addPr(3, [file("c/z.ts")], { state: "closed", mergedAt: "2026-11-02T00:00:00Z" });
    gh.addPr(4, [file("d/w.ts")], { state: "closed", mergedAt: "2026-11-03T00:00:00Z" });
    const pulls = await collectMergedPulls(gh, repo, 2);
    expect(pulls.map((p) => p.number)).toEqual([4, 3]);
    expect(pulls[0]?.paths).toEqual(["d/w.ts"]);
    expect(gh.checkRuns).toEqual([]);
  });
});

describe("helpers", () => {
  it("reads default_level from an existing policy, else L2", () => {
    expect(defaultLevelOf("version: 1\ndefault_level: L3\n")).toBe("L3");
    expect(defaultLevelOf(null)).toBe("L2");
  });

  it("parses GitHub remotes in ssh and https form", () => {
    expect(parseGitHubRemote("git@github.com:acme/app.git\n")).toEqual(repo);
    expect(parseGitHubRemote("https://github.com/acme/app")).toEqual(repo);
    expect(parseGitHubRemote("https://example.com/acme/app")).toBeNull();
  });
});
