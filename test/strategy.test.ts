import { describe, expect, it } from "vitest";
import {
  advance,
  evaluateGate,
  isMissCandidate,
  planSteps,
  strategyFor,
} from "../src/core/strategy.js";
import type { ReviewStep } from "../src/core/types.js";
import { fixturePolicy } from "./policy-fixture.js";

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
