import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { embedDecision, extractDecision } from "../src/core/decision.js";
import { buildReport, type DecisionRecord } from "../src/core/report.js";
import type { Decision } from "../src/core/types.js";
import { labelsFor } from "../src/engine/publish.js";
import { loadPolicy, PolicyError } from "../src/policy/load.js";
import { fixturePolicy, POLICY_YAML } from "./policy-fixture.js";

function errorOf(yaml: string): string {
  let error: unknown;
  try {
    loadPolicy(yaml, {});
  } catch (e) {
    error = e;
  }
  expect(error).toBeInstanceOf(PolicyError);
  return (error as Error).message;
}

describe("loadPolicy", () => {
  it("accepts the shipped example policy", () => {
    const text = readFileSync("examples/acme-bookmarks/.review-policy.yaml", "utf8");
    const { policy } = loadPolicy(text, {
      TRIAGE_BASE_URL: "https://x.test/v1",
      TRIAGE_MODEL: "m",
    });
    expect(policy.mode).toBe("shadow");
    expect(policy.downgrade?.classes.map((c) => c.name)).toContain("llm-judgment");
  });

  it("rejects a missing strategy", () => {
    expect(errorOf(POLICY_YAML.replace(/ {2}L0: \{ type: skip \}\n/, ""))).toContain(
      "strategies.L0",
    );
  });

  it("rejects unknown reviewers and require_human without a human reviewer", () => {
    const msg = errorOf(
      POLICY_YAML.replace("reviewers: [self] }", "reviewers: [nobody] }").replace(
        / {2}humans:\n {4}adapter: human\n {4}maintainers: \["@boss"\]\n/,
        "",
      ),
    );
    expect(msg).toContain('unknown reviewer "nobody"');
    expect(msg).toContain("no reviewer with adapter: human");
  });

  it("hashes the raw text", () => {
    expect(fixturePolicy().hash).toBe(fixturePolicy().hash);
    expect(fixturePolicy((y) => `${y}\n# comment`).hash).not.toBe(fixturePolicy().hash);
  });
});

function decision(over: Partial<Decision> & { reason?: string; cls?: string | null }): Decision {
  return {
    schema: 1,
    repo: "acme/app",
    pr: 1,
    headSha: "h",
    baseSha: "b",
    policyHash: "x",
    mode: "shadow",
    author: { login: "a", association: "MEMBER" },
    rule: { level: "L2", floor: "L0", matched: [], requireHuman: false, unmatchedFiles: 0 },
    triage: { ok: true, proposedLevel: "L1", reasons: ["--> </details> |"] },
    checkers: {},
    resolution: {
      finalLevel: "L2",
      applied: false,
      audit: false,
      downgrade: {
        className: over.cls === undefined ? "llm-judgment" : over.cls,
        stage: "shadow",
        effectiveStage: "shadow",
        reason: (over.reason ?? "shadow") as Decision["resolution"]["downgrade"]["reason"],
        targetLevel: "L1",
      },
    },
    strategyLevel: "L2",
    steps: [{ reviewer: "coderabbit", role: "cascade", state: "skipped" }],
    gate: {
      conclusion: "neutral",
      enforcedConclusion: "success",
      reasons: [],
      humanRequired: false,
      humanApproved: false,
    },
    missCandidate: false,
    decidedAt: "2026-11-01T00:00:00Z",
    updatedAt: "2026-11-01T00:00:00Z",
    ...over,
  };
}

describe("decision embedding", () => {
  it("round-trips even when model text contains comment terminators", () => {
    const d = decision({});
    const summary = `hello\n${embedDecision(d)}\nbye`;
    expect(extractDecision(summary)).toEqual(d);
    expect(extractDecision("no marker")).toBeNull();
  });
});

describe("buildReport", () => {
  const { policy } = fixturePolicy();

  it("recommends promotion only with enough clean data", () => {
    const clean: DecisionRecord[] = Array.from({ length: 60 }, () => ({
      decision: decision({}),
      labels: [],
      source: "replay",
    }));
    const c = buildReport(clean, policy).classes.find((x) => x.name === "llm-judgment");
    expect(c?.shadow).toBe(60);
    // llm-judgment has no checker, so it needs twice the data: 60.
    expect(c?.recommendation).toMatch(/^promote to sampled/);

    const few = buildReport(clean.slice(0, 59), policy).classes.find(
      (x) => x.name === "llm-judgment",
    );
    expect(few?.recommendation).toMatch(/^keep: 59\/60/);
  });

  it("blocks promotion on unresolved candidates and recommends demotion on confirmed misses", () => {
    const base: DecisionRecord[] = Array.from({ length: 60 }, () => ({
      decision: decision({}),
      labels: [],
      source: "replay",
    }));
    const withCandidate = [
      ...base,
      { decision: decision({}), labels: ["review-miss:candidate"], source: "replay" as const },
    ];
    expect(
      buildReport(withCandidate, policy).classes.find((x) => x.name === "llm-judgment")
        ?.recommendation,
    ).toMatch(/^keep: 1 review-miss/);
    const withMiss = [
      ...base,
      { decision: decision({}), labels: ["review-miss"], source: "replay" as const },
    ];
    expect(
      buildReport(withMiss, policy).classes.find((x) => x.name === "llm-judgment")?.recommendation,
    ).toMatch(/^demote/);
  });
});

describe("labelsFor", () => {
  it("labels a class only when the decision counts towards its record", () => {
    expect(labelsFor(decision({}))).toContain("rv:class:llm-judgment");
    expect(labelsFor(decision({ reason: "author_not_eligible" }))).not.toContain(
      "rv:class:llm-judgment",
    );
  });
});
