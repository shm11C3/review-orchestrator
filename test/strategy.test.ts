import { describe, expect, it } from "vitest";
import {
  advance,
  blockingFinding,
  evaluateGate,
  isMissCandidate,
  planSteps,
  strategyFor,
} from "../src/core/strategy.js";
import type { ReviewStep } from "../src/core/types.js";
import { loadPolicy } from "../src/policy/load.js";
import { fixturePolicy, POLICY_YAML } from "./policy-fixture.js";

const { policy } = fixturePolicy();

function set(steps: ReviewStep[], reviewer: string, patch: Partial<ReviewStep>): ReviewStep[] {
  return steps.map((s) => (s.reviewer === reviewer && s.role !== "audit" ? { ...s, ...patch } : s));
}

describe("planSteps", () => {
  it("plans primary, dormant cascade and fallback steps", () => {
    expect(planSteps(policy, "L2", null).map((s) => `${s.reviewer}:${s.role}`)).toEqual([
      "self:primary",
      "coderabbit:cascade",
    ]);
    expect(planSteps(policy, "L3", null).map((s) => `${s.reviewer}:${s.role}`)).toEqual([
      "coderabbit:primary",
      "self:fallback",
    ]);
    expect(planSteps(policy, "L0", null)).toEqual([]);
  });

  it("adds the pre-downgrade strategy as audit steps", () => {
    expect(planSteps(policy, "L1", "L3").map((s) => `${s.reviewer}:${s.role}`)).toEqual([
      "self:primary",
      "coderabbit:audit",
    ]);
  });
});

describe("advance: cascade", () => {
  const strategy = strategyFor(policy, "L2");

  it("escalates when the cheap reviewer finds something serious", () => {
    let steps = planSteps(policy, "L2", null);
    expect(advance(steps, strategy).toTrigger).toEqual([0]);
    steps = set(steps, "self", { state: "completed", findingsCount: 2, maxSeverity: "high" });
    expect(advance(steps, strategy).toTrigger).toEqual([1]);
  });

  it("skips the expensive reviewer when nothing serious is found", () => {
    let steps = planSteps(policy, "L2", null);
    steps = set(steps, "self", { state: "completed", findingsCount: 1, maxSeverity: "low" });
    const next = advance(steps, strategy);
    expect(next.toTrigger).toEqual([]);
    expect(next.steps[1]?.state).toBe("skipped");
  });

  it("escalates when the cheap reviewer is unavailable", () => {
    let steps = planSteps(policy, "L2", null);
    steps = set(steps, "self", { state: "unavailable" });
    expect(advance(steps, strategy).toTrigger).toEqual([1]);
  });
});

describe("advance + gate: fallback", () => {
  const strategy = strategyFor(policy, "L3");

  it("triggers the fallback when the primary is unavailable, and keeps L3 blocked", () => {
    let steps = planSteps(policy, "L3", null);
    steps = set(steps, "coderabbit", { state: "unavailable" });
    const next = advance(steps, strategy);
    expect(next.toTrigger).toEqual([1]);
    steps = set(next.steps, "self", { state: "completed", findingsCount: 0 });
    const gate = evaluateGate({
      level: "L3",
      strategy,
      steps,
      humanRequired: false,
      humanApproved: false,
      mode: "enforce",
    });
    expect(gate.enforcedConclusion).toBe("action_required");
    expect(gate.reasons.join(" ")).toContain("does not satisfy");
  });

  it("succeeds when the primary completes", () => {
    const steps = set(planSteps(policy, "L3", null), "coderabbit", {
      state: "completed",
      findingsCount: 3,
    });
    const next = advance(steps, strategy);
    const gate = evaluateGate({
      level: "L3",
      strategy,
      steps: next.steps,
      humanRequired: false,
      humanApproved: false,
      mode: "enforce",
    });
    expect(gate.conclusion).toBe("success");
    expect(next.steps[1]?.state).toBe("skipped");
  });

  it("is pending while a required reviewer runs, and neutral in shadow mode", () => {
    const steps = set(planSteps(policy, "L3", null), "coderabbit", { state: "triggered" });
    const g = evaluateGate({
      level: "L3",
      strategy,
      steps,
      humanRequired: false,
      humanApproved: false,
      mode: "shadow",
    });
    expect(g.conclusion).toBe("neutral");
    expect(g.enforcedConclusion).toBe("pending");
  });

  it("requires maintainer approval when asked", () => {
    const steps = set(planSteps(policy, "L4", null), "coderabbit", { state: "completed" });
    const s = strategyFor(policy, "L4");
    expect(
      evaluateGate({
        level: "L4",
        strategy: s,
        steps,
        humanRequired: true,
        humanApproved: false,
        mode: "enforce",
      }).conclusion,
    ).toBe("action_required");
    expect(
      evaluateGate({
        level: "L4",
        strategy: s,
        steps,
        humanRequired: true,
        humanApproved: true,
        mode: "enforce",
      }).conclusion,
    ).toBe("success");
  });
});

describe("isMissCandidate", () => {
  it("flags a shadow downgrade when the original-level review found something serious", () => {
    const steps: ReviewStep[] = [
      {
        reviewer: "self",
        role: "primary",
        state: "completed",
        findingsCount: 1,
        maxSeverity: "critical",
      },
    ];
    expect(isMissCandidate("shadow", false, steps)).toBe(true);
    expect(isMissCandidate("not_a_downgrade", false, steps)).toBe(false);
  });

  it("flags an applied downgrade when the audit found something, treating unknown severity as serious", () => {
    const steps: ReviewStep[] = [
      { reviewer: "self", role: "primary", state: "completed", findingsCount: 0 },
      {
        reviewer: "coderabbit",
        role: "audit",
        state: "completed",
        findingsCount: 2,
        severityUnknown: true,
      },
    ];
    expect(isMissCandidate("applied", true, steps)).toBe(true);
    expect(isMissCandidate("applied", false, steps)).toBe(false);
  });
});

const strategyOf = (strategyLine: string) =>
  strategyFor(
    loadPolicy(POLICY_YAML.replace(/ {2}L3: .*\n/, `  L3: ${strategyLine}\n`), {}).policy,
    "L3",
  );
const done = (reviewer: string, role: ReviewStep["role"], patch: Partial<ReviewStep>) =>
  ({ reviewer, role, state: "completed", ...patch }) as ReviewStep;
const gateFor = (
  strategy: ReturnType<typeof strategyOf>,
  steps: ReviewStep[],
  blockReason?: string,
  humanApproved = false,
) =>
  evaluateGate({
    level: "L2",
    strategy,
    steps,
    humanRequired: blockReason !== undefined,
    humanApproved,
    ...(blockReason ? { blockReason } : {}),
    mode: "enforce",
  });

describe("block_on", () => {
  const blocking = "{ type: review, reviewers: [coderabbit], fallback: self, block_on: {} }";

  it("defaults min_severity to high when block_on is present, and is off when absent", () => {
    expect(strategyOf(blocking)).toMatchObject({ block_on: { min_severity: "high" } });
    const plain = strategyOf("{ type: review, reviewers: [self] }");
    expect("block_on" in plain && plain.block_on).toBeFalsy();
  });

  it("does not block a high finding without block_on (unchanged behaviour)", () => {
    const strategy = strategyOf("{ type: review, reviewers: [self] }");
    const steps = [done("self", "primary", { maxSeverity: "critical", findingsCount: 3 })];
    expect(blockingFinding(strategy, steps)).toBeUndefined();
    expect(gateFor(strategy, steps).enforcedConclusion).toBe("success");
  });

  it("names the reviewer and severity, and only blocks at or above the threshold", () => {
    const strategy = strategyOf("{ type: review, reviewers: [self], block_on: {} }");
    expect(blockingFinding(strategy, [done("self", "primary", { maxSeverity: "high" })])).toContain(
      "self reported a high finding",
    );
    expect(
      blockingFinding(strategy, [done("self", "primary", { maxSeverity: "medium" })]),
    ).toBeUndefined();
  });

  it("holds the gate with the block reason until approved, then passes", () => {
    const strategy = strategyOf("{ type: review, reviewers: [self], block_on: {} }");
    const steps = [done("self", "primary", { maxSeverity: "high" })];
    const reason = blockingFinding(strategy, steps);
    const held = gateFor(strategy, steps, reason);
    expect(held.enforcedConclusion).toBe("action_required");
    expect(held.reasons.join(" ")).toContain("self reported a high finding");
    expect(gateFor(strategy, steps, reason, true).enforcedConclusion).toBe("success");
  });

  it("never blocks on a reviewer that cannot report severity, even with findings", () => {
    const steps = [
      done("coderabbit", "primary", { severityUnknown: true, findingsCount: 9 }),
      { reviewer: "self", role: "fallback", state: "skipped" } as ReviewStep,
    ];
    expect(blockingFinding(strategyOf(blocking), steps)).toBeUndefined();
  });

  it("holds on a CodeRabbit review that requested changes, but not on findings alone", () => {
    const strategy = strategyOf(blocking);
    const requested = [
      done("coderabbit", "primary", {
        severityUnknown: true,
        findingsCount: 4,
        changesRequested: true,
      }),
      { reviewer: "self", role: "fallback", state: "skipped" } as ReviewStep,
    ];
    const reason = blockingFinding(strategy, requested);
    expect(reason).toBe(
      "coderabbit requested changes (block_on change_requests); a maintainer must approve",
    );
    expect(gateFor(strategy, requested, reason).enforcedConclusion).toBe("action_required");
    expect(gateFor(strategy, requested, reason, true).enforcedConclusion).toBe("success");
  });

  it("ignores change requests when change_requests is false, on audit steps, and on unfinished steps", () => {
    const off = strategyOf(
      "{ type: review, reviewers: [coderabbit], block_on: { change_requests: false } }",
    );
    const cr = { severityUnknown: true, changesRequested: true };
    expect(blockingFinding(off, [done("coderabbit", "primary", cr)])).toBeUndefined();
    const on = strategyOf("{ type: review, reviewers: [self], block_on: {} }");
    expect(blockingFinding(on, [done("coderabbit", "audit", cr)])).toBeUndefined();
    expect(
      blockingFinding(on, [done("coderabbit", "primary", { ...cr, state: "triggered" })]),
    ).toBeUndefined();
  });

  it("reports a severity hit and a change request together", () => {
    const strategy = strategyOf("{ type: cascade, reviewers: [self, coderabbit], block_on: {} }");
    const reason = blockingFinding(strategy, [
      done("self", "primary", { maxSeverity: "high" }),
      done("coderabbit", "cascade", { severityUnknown: true, changesRequested: true }),
    ]);
    expect(reason).toContain("self reported a high finding");
    expect(reason).toContain("coderabbit requested changes");
  });

  it("blocks on a fallback's high finding but not on an audit step's", () => {
    const strategy = strategyOf(blocking);
    expect(
      blockingFinding(strategy, [
        done("coderabbit", "primary", { state: "unavailable" }),
        done("self", "fallback", { maxSeverity: "high" }),
      ]),
    ).toContain("self reported a high finding");
    expect(
      blockingFinding(strategy, [
        done("coderabbit", "primary", { severityUnknown: true }),
        done("self", "audit", { maxSeverity: "critical" }),
      ]),
    ).toBeUndefined();
  });

  it("is independent of escalate_on", () => {
    const strategy = strategyOf(
      "{ type: cascade, reviewers: [self, coderabbit], escalate_on: { min_severity: critical }, block_on: { min_severity: medium } }",
    );
    const steps = [
      done("self", "primary", { maxSeverity: "medium" }),
      { reviewer: "coderabbit", role: "cascade", state: "planned" } as ReviewStep,
    ];
    expect(advance(steps, strategy).toTrigger).toEqual([]);
    expect(blockingFinding(strategy, steps)).toContain("medium");
  });
});
