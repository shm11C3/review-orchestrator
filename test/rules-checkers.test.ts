import { describe, expect, it } from "vitest";
import { runCheckers, splitPatch } from "../src/checkers/index.js";
import { evaluateRules } from "../src/core/rules.js";
import { file, prContext } from "./fakes.js";
import { fixturePolicy } from "./policy-fixture.js";

const { policy } = fixturePolicy();

describe("evaluateRules", () => {
  it("takes the strictest rule across files and ORs require_human", () => {
    const r = evaluateRules(
      prContext([
        file("README.md"),
        file(".github/workflows/ci.yml"),
        file("src/components/A.tsx"),
      ]),
      policy,
    );
    expect(r.level).toBe("L4");
    expect(r.floor).toBe("L4");
    expect(r.requireHuman).toBe(true);
    expect(r.matched).toEqual(["docs", "release", "ui"]);
  });

  it("uses default_level for files no rule matches", () => {
    const r = evaluateRules(prContext([file("README.md"), file("src/lib/x.ts")]), policy);
    expect(r.level).toBe("L2");
    expect(r.unmatchedFiles).toBe(1);
  });

  it("matches the old path of a rename, so moving a file out of a protected path is caught", () => {
    const r = evaluateRules(
      prContext([
        file("docs/ci.md", { status: "renamed", previousPath: ".github/workflows/ci.yml" }),
      ]),
      policy,
    );
    expect(r.level).toBe("L4");
  });

  it("never goes below default_level for an empty or truncated file list", () => {
    expect(evaluateRules(prContext([]), policy).level).toBe("L2");
    expect(
      evaluateRules(prContext([file("README.md")], { filesTruncated: true }), policy).level,
    ).toBe("L2");
  });

  it("matches lockfiles by basename in any directory", () => {
    const r = evaluateRules(prContext([file("crates/x/Cargo.lock")]), policy);
    expect(r.matched).toEqual(["deps"]);
  });
});

describe("checkers", () => {
  it("lockfile_only", () => {
    expect(
      runCheckers(prContext([file("Cargo.lock"), file("a/package-lock.json")]), policy)
        .lockfile_only,
    ).toBe(true);
    expect(
      runCheckers(prContext([file("Cargo.lock"), file("Cargo.toml")]), policy).lockfile_only,
    ).toBe(false);
  });

  it("rename_only requires zero changes", () => {
    const pure = file("b.ts", {
      status: "renamed",
      previousPath: "a.ts",
      changes: 0,
      additions: 0,
      deletions: 0,
    });
    const edited = file("b.ts", { status: "renamed", previousPath: "a.ts", changes: 2 });
    expect(runCheckers(prContext([pure]), policy).rename_only).toBe(true);
    expect(runCheckers(prContext([edited]), policy).rename_only).toBe(false);
  });

  it("whitespace_only compares added and removed lines without whitespace", () => {
    const ws = file("a.ts", { patch: "@@ -1 +1 @@\n-const  x = 1;\n+const x = 1;" });
    const real = file("a.ts", { patch: "@@ -1 +1 @@\n-const x = 1;\n+const x = 2;" });
    const noPatch = file("a.bin", { patch: undefined });
    expect(runCheckers(prContext([ws]), policy).whitespace_only).toBe(true);
    expect(runCheckers(prContext([real]), policy).whitespace_only).toBe(false);
    expect(runCheckers(prContext([noPatch]), policy).whitespace_only).toBe(false);
  });

  it("all checkers are false when the file list is truncated", () => {
    const res = runCheckers(prContext([file("README.md")], { filesTruncated: true }), policy);
    expect(Object.values(res).every((v) => v === false)).toBe(true);
  });

  it("splitPatch ignores file headers", () => {
    expect(splitPatch("--- a/x\n+++ b/x\n@@\n-a\n+b")).toEqual({ added: ["b"], removed: ["a"] });
  });
});
