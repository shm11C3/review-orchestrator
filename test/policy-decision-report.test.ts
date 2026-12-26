import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { embedDecision, extractDecision, renderSummary } from "../src/core/decision.js";
import { buildReport, type DecisionRecord, renderReport } from "../src/core/report.js";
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

const withHuman = (human: string) =>
  loadPolicy(`${POLICY_YAML}approval:\n  human: ${human}\n`, {}).policy.approval;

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

  it("accepts merge as a way to approve, alone or with others, and defaults the bot flag off", () => {
    expect(withHuman("[merge]")).toMatchObject({
      human: ["merge"],
      bot_approves_require_human: false,
    });
    expect(withHuman("[merge, review, comment, button]").human).toHaveLength(4);
    expect(
      loadPolicy(`${POLICY_YAML}approval:\n  bot_approves_require_human: true\n`, {}).policy
        .approval.bot_approves_require_human,
    ).toBe(true);
    expect(fixturePolicy().policy.approval.bot_approves_require_human).toBe(false);
  });

  it("needs no human reviewer for require_human when the maintainer merges", () => {
    const noHumans = POLICY_YAML.replace(
      / {2}humans:\n {4}adapter: human\n {4}maintainers: \["@boss"\]\n/,
      "",
    );
    expect(() => loadPolicy(noHumans, {})).toThrow("no reviewer with adapter: human");
    expect(() => loadPolicy(`${noHumans}approval:\n  human: [merge]\n`, {})).not.toThrow();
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

const step = (
  reviewer: string,
  over: Partial<Decision["steps"][number]> = {},
): Decision["steps"][number] => ({ reviewer, role: "primary", state: "completed", ...over });
const rec = (over: Partial<Decision>, labels: string[] = []): DecisionRecord => ({
  decision: decision(over),
  labels,
  source: "replay",
});

describe("reviewer quality in the report", () => {
  it("counts runs, states, findings and the worst severity per reviewer", () => {
    const q = buildReport([
      rec({
        steps: [
          step("self", { findingsCount: 2, maxSeverity: "high" }),
          step("coderabbit", { state: "unavailable" }),
        ],
      }),
      rec({
        pr: 2,
        steps: [step("self", { findingsCount: 0 }), step("coderabbit", { state: "skipped" })],
      }),
    ]).quality;
    const self = q.reviewers.find((r) => r.name === "self");
    expect(self).toMatchObject({ runs: 2, completed: 2, findings: 2, clean: 1 });
    expect(self?.maxSeverity.high).toBe(1);
    expect(q.reviewers.find((r) => r.name === "coderabbit")).toMatchObject({
      runs: 2,
      completed: 0,
      unavailable: 1,
      skipped: 1,
    });
  });

  it("attributes block_on holds to the reviewers named in the gate reason", () => {
    const reason = "self reported a high finding (block_on high); a maintainer must approve";
    const q = buildReport([
      rec({
        steps: [step("self", { findingsCount: 1, maxSeverity: "high" }), step("coderabbit")],
        gate: {
          conclusion: "action_required",
          enforcedConclusion: "action_required",
          reasons: [reason],
          humanRequired: true,
          humanApproved: false,
        },
      }),
    ]).quality;
    expect(q.reviewers.find((r) => r.name === "self")?.blockOnHolds).toBe(1);
    expect(q.reviewers.find((r) => r.name === "coderabbit")?.blockOnHolds).toBe(0);
  });

  it("compares two reviewers only on the same PR head where both completed", () => {
    const flag = (r: string) => step(r, { findingsCount: 1, maxSeverity: "critical" });
    const q = buildReport([
      rec({ pr: 1, steps: [flag("self"), flag("coderabbit")] }),
      rec({
        pr: 2,
        steps: [step("self", { findingsCount: 0 }), step("coderabbit", { findingsCount: 0 })],
      }),
      rec({ pr: 3, steps: [flag("self"), step("coderabbit", { findingsCount: 0 })] }),
      rec({ pr: 4, steps: [flag("self"), step("coderabbit", { state: "unavailable" })] }),
    ]).quality;
    expect(q.pairs).toHaveLength(1);
    expect(q.pairs[0]).toMatchObject({
      a: "coderabbit",
      b: "self",
      compared: 3,
      counts: { both_flagged: 1, both_clean: 1, disagree: 1, other: 0 },
    });
  });

  // Protects: a carried review is of other code, so it is not paired, but the run is counted.
  it("leaves a carried review out of the agreement table", () => {
    const q = buildReport([
      rec({
        steps: [
          step("self", { findingsCount: 0 }),
          step("coderabbit", { findingsCount: 1, severityUnknown: true, reviewedHead: "old" }),
        ],
      }),
    ]).quality;
    expect(q.pairs).toEqual([]);
    expect(q.reviewers.find((r) => r.name === "coderabbit")?.completed).toBe(1);
  });

  it("treats any finding from a reviewer without severity as flagged", () => {
    const q = buildReport([
      rec({
        steps: [
          step("self", { findingsCount: 1, maxSeverity: "critical" }),
          step("coderabbit", { findingsCount: 3, severityUnknown: true }),
        ],
      }),
    ]).quality;
    expect(q.pairs[0]?.counts.both_flagged).toBe(1);
  });

  it("counts review-miss candidates by the level the reviewer ran at", () => {
    const q = buildReport([
      rec({ strategyLevel: "L3", steps: [step("self")] }, ["review-miss:candidate"]),
      rec({ pr: 2, strategyLevel: "L3", steps: [step("self")], missCandidate: true }),
      rec({ pr: 3, strategyLevel: "L1", steps: [step("self")] }),
    ]).quality;
    expect(q.reviewers[0]?.candidatesByLevel).toMatchObject({ L3: 2, L1: 0 });
  });

  it("counts an audit reviewer's candidate at the pre-downgrade rule level, not the downgraded one", () => {
    const q = buildReport([
      rec({
        rule: { level: "L3", floor: "L1", matched: [], requireHuman: false, unmatchedFiles: 0 },
        strategyLevel: "L1",
        steps: [
          step("cheap"),
          step("deep", { role: "audit", maxSeverity: "high", findingsCount: 1 }),
        ],
        missCandidate: true,
      }),
    ]).quality;
    const by = (n: string) => q.reviewers.find((r) => r.name === n)?.candidatesByLevel;
    expect(by("deep")).toMatchObject({ L3: 1, L1: 0 });
    expect(by("cheap")).toMatchObject({ L1: 1, L3: 0 });
  });

  it("states that cost is not estimated", () => {
    const text = renderReport(buildReport([rec({ steps: [step("self")] })]));
    expect(text).toContain("Cost is not estimated");
    expect(text).toContain("Reviewer quality");
  });
});

const merged = (verdicts: Record<string, "approve" | "request_changes">, pr = 1) =>
  ({
    decision: decision({
      pr,
      merge: { by: "boss", at: "t", gateConclusion: "success", verdicts },
    }),
    labels: [],
    source: "check_run",
  }) satisfies DecisionRecord;

describe("merge outcomes in the report (ADR 0016)", () => {
  // Protects: the evidence for trusting the verdict: how often a maintainer merged against it.
  it("counts merges after an approve and merges while the reviewer requested changes", () => {
    const q = buildReport(
      [
        merged({ self: "approve" }, 1),
        merged({ self: "approve" }, 2),
        merged({ self: "request_changes" }, 3),
        { decision: decision({ pr: 4 }), labels: [], source: "check_run" },
      ],
      undefined,
    ).quality;
    const self = q.reviewers.find((r) => r.name === "self");
    expect(self).toMatchObject({ mergedAfterApproval: 2, mergedWhileRequestedChanges: 1 });
    expect(renderReport(buildReport([merged({ self: "request_changes" })]))).toContain(
      "merged while it requested changes 1",
    );
  });
});

describe("the merge record in the check summary", () => {
  it("shows the verdicts in the reviewer table and who merged", () => {
    const d = decision({
      steps: [
        {
          reviewer: "self",
          role: "primary",
          state: "completed",
          verdict: "request_changes",
          verdictReason: "bug | here",
        },
      ],
      merge: {
        by: "boss",
        at: "t",
        gateConclusion: "action_required",
        verdicts: { self: "request_changes" },
      },
    });
    const text = renderSummary(d);
    expect(text).toContain("request_changes – bug &#124; here");
    expect(text).toContain(
      "**Merged** by @boss at t with the gate action_required (self: request_changes)",
    );
  });
});
