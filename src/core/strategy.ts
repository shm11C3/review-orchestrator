import type { Policy, StrategyConfig } from "../policy/schema.js";
import { compareLevel, type Level } from "./levels.js";
import {
  type GateConclusion,
  type HumanApproval,
  type GateState,
  type ReviewStep,
  type Severity,
  severityAtLeast,
} from "./types.js";

export function strategyFor(policy: Policy, level: Level): StrategyConfig {
  const s = policy.strategies[level];
  if (!s) throw new Error(`no strategy for ${level}`);
  return s;
}

function step(reviewer: string, role: ReviewStep["role"]): ReviewStep {
  return { reviewer, role, state: "planned" };
}

/**
 * Initial review steps for a strategy. Cascade and fallback steps start dormant and are
 * only triggered by `advance`. Audit steps run the strategy of the pre-downgrade level.
 */
export function planSteps(policy: Policy, level: Level, auditLevel: Level | null): ReviewStep[] {
  const s = strategyFor(policy, level);
  const steps: ReviewStep[] = [];
  if (s.type === "review") {
    for (const r of s.reviewers) steps.push(step(r, "primary"));
  } else if (s.type === "cascade") {
    s.reviewers.forEach((r, i) => {
      steps.push(step(r, i === 0 ? "primary" : "cascade"));
    });
  }
  if (s.type !== "skip" && s.fallback) steps.push(step(s.fallback, "fallback"));

  if (auditLevel) {
    const a = strategyFor(policy, auditLevel);
    const auditReviewers = a.type === "skip" ? [] : a.reviewers;
    const already = new Set(steps.filter((x) => x.role !== "fallback").map((x) => x.reviewer));
    for (const r of auditReviewers) {
      if (!already.has(r)) steps.push(step(r, "audit"));
    }
  }
  return steps;
}

const isOpen = (s: ReviewStep) => s.state === "planned" || s.state === "triggered";
const isDead = (s: ReviewStep) => s.state === "unavailable" || s.state === "failed";

function escalates(s: ReviewStep, min: Severity): boolean {
  if (isDead(s)) return true;
  if (s.state !== "completed") return false;
  if (s.maxSeverity) return severityAtLeast(s.maxSeverity, min);
  // A reviewer that cannot report severity escalates on any finding.
  return Boolean(s.severityUnknown && (s.findingsCount ?? 0) > 0);
}

/**
 * Move the plan forward: returns the updated steps and the indexes to trigger now.
 * Pure: the caller triggers the reviewers and writes their observations back.
 */
export function advance(
  steps: ReviewStep[],
  strategy: StrategyConfig,
): { steps: ReviewStep[]; toTrigger: number[] } {
  const next = steps.map((s) => ({ ...s }));
  const toTrigger: number[] = [];

  next.forEach((s, i) => {
    if (s.state === "planned" && (s.role === "primary" || s.role === "audit")) toTrigger.push(i);
  });

  if (strategy.type === "cascade") {
    const chain = next
      .map((s, i) => ({ s, i }))
      .filter(({ s }) => s.role === "primary" || s.role === "cascade");
    for (let k = 0; k < chain.length - 1; k++) {
      const cur = chain[k]?.s as ReviewStep;
      const nxt = chain[k + 1] as { s: ReviewStep; i: number };
      if (cur.state === "skipped") {
        if (nxt.s.state === "planned") nxt.s.state = "skipped";
        continue;
      }
      if (isOpen(cur)) break;
      if (nxt.s.state !== "planned") continue;
      if (escalates(cur, strategy.escalate_on.min_severity)) {
        toTrigger.push(nxt.i);
      } else {
        nxt.s.state = "skipped";
      }
    }
  }

  if (strategy.type !== "skip") {
    const required = next.filter((s) => s.role === "primary" || s.role === "cascade");
    const lastLive = required.toReversed().find((s) => s.state !== "skipped");
    const fallbackIdx = next.findIndex((s) => s.role === "fallback");
    const fb = next[fallbackIdx];
    if (fb && fb.state === "planned") {
      const needFallback =
        strategy.type === "review"
          ? required.some(isDead) && !required.some(isOpen)
          : lastLive !== undefined && isDead(lastLive) && !required.some(isOpen);
      if (needFallback) toTrigger.push(fallbackIdx);
      else if (!required.some(isOpen) && !required.some(isDead)) fb.state = "skipped";
    }
  }

  return { steps: next, toTrigger: [...new Set(toTrigger)].toSorted((a, b) => a - b) };
}

export interface GateInput {
  level: Level;
  strategy: StrategyConfig;
  steps: ReviewStep[];
  humanRequired: boolean;
  humanApproved: boolean;
  /**
   * Set when a review reported a finding that `block_on` treats as blocking (see
   * `blockingFinding`). The caller then requires maintainer approval for this head.
   */
  blockReason?: string;
  /** Why human approval is missing; defaults to a generic message. */
  humanReason?: string;
  approvals?: HumanApproval[];
  mode: Policy["mode"];
}

/**
 * Merge gate (spec §7.1). A fallback satisfies the requirement only below L3; at L3+
 * it leaves the gate at action_required so a maintainer decides.
 */
export function evaluateGate(input: GateInput): GateState {
  const { strategy, steps } = input;
  const reasons: string[] = [];
  let pending = false;
  let blocked = false;

  if (strategy.type !== "skip") {
    const required = steps.filter((s) => s.role === "primary" || s.role === "cascade");
    const fb = steps.find((s) => s.role === "fallback");
    if (required.some(isOpen)) {
      pending = true;
      reasons.push("waiting for required reviewers");
    } else {
      const live = required.filter((s) => s.state !== "skipped");
      const dead = strategy.type === "review" ? live.filter(isDead) : live.slice(-1).filter(isDead);
      if (dead.length > 0) {
        const names = dead.map((d) => d.reviewer).join(", ");
        if (!fb) {
          blocked = true;
          reasons.push(`required reviewer unavailable (${names}) and no fallback configured`);
        } else if (isOpen(fb)) {
          pending = true;
          reasons.push(`waiting for fallback reviewer ${fb.reviewer} (${names} unavailable)`);
        } else if (fb.state !== "completed") {
          blocked = true;
          reasons.push(
            `required reviewer and fallback both unavailable (${names}, ${fb.reviewer})`,
          );
        } else if (compareLevel(input.level, "L3") >= 0) {
          blocked = true;
          reasons.push(
            `fallback ${fb.reviewer} reviewed instead of ${names}; at ${input.level} this does not satisfy the required review`,
          );
        } else {
          reasons.push(`fallback ${fb.reviewer} reviewed instead of ${names}`);
        }
      }
    }
  }

  if (input.blockReason) {
    if (input.humanApproved) reasons.push(`${input.blockReason}; cleared by maintainer approval`);
    else {
      blocked = true;
      reasons.push(input.blockReason);
    }
  }

  if (input.humanRequired && !input.humanApproved) {
    blocked = true;
    reasons.push(input.humanReason ?? "maintainer approval required");
  }

  const enforced: Exclude<GateConclusion, "neutral"> = pending
    ? "pending"
    : blocked
      ? "action_required"
      : "success";
  if (enforced === "success" && reasons.length === 0) reasons.push("all requirements met");

  return {
    conclusion: input.mode === "shadow" ? "neutral" : enforced,
    enforcedConclusion: enforced,
    reasons,
    humanRequired: input.humanRequired,
    humanApproved: input.humanApproved,
    ...(input.approvals?.length ? { approvals: input.approvals } : {}),
  };
}

/** Present in the gate reason that `blockingFinding` produces; `report` counts holds by it. */
export const BLOCK_ON_MARKER = "(block_on ";

/**
 * The reason the gate is blocked by findings (`block_on`), or undefined. Only completed
 * primary, cascade and fallback steps count, and audit steps never block. A step blocks
 * when it reported a severity at or above the threshold, or (with `change_requests`) when
 * its review requested changes. A reviewer that cannot report severity (for example
 * CodeRabbit, whose output is not parsed for severity) and did not request changes never
 * blocks, however many findings it has.
 */
export function blockingFinding(strategy: StrategyConfig, steps: ReviewStep[]): string | undefined {
  if (strategy.type === "skip" || !strategy.block_on) return undefined;
  const min = strategy.block_on.min_severity;
  const counted = steps.filter((s) => s.role !== "audit" && s.state === "completed");
  const reasons: string[] = [];

  const hits = counted.filter(
    (s) => s.maxSeverity !== undefined && severityAtLeast(s.maxSeverity, min),
  );
  if (hits.length > 0) {
    const worst = hits.reduce((a, b) =>
      severityAtLeast(b.maxSeverity as Severity, a.maxSeverity as Severity) ? b : a,
    ).maxSeverity as Severity;
    const names = hits.map((s) => s.reviewer).join(", ");
    reasons.push(
      `${names} reported a ${worst} finding ${BLOCK_ON_MARKER}${min}); a maintainer must approve`,
    );
  }

  if (strategy.block_on.change_requests) {
    const requested = counted.filter((s) => s.changesRequested);
    if (requested.length > 0) {
      const names = requested.map((s) => s.reviewer).join(", ");
      reasons.push(
        `${names} requested changes ${BLOCK_ON_MARKER}change_requests); a maintainer must approve`,
      );
    }
  }
  return reasons.length > 0 ? reasons.join("; ") : undefined;
}

function foundSomething(s: ReviewStep, min: Severity): boolean {
  if (s.state !== "completed") return false;
  if (s.maxSeverity) return severityAtLeast(s.maxSeverity, min);
  return Boolean(s.severityUnknown && (s.findingsCount ?? 0) > 0);
}

/**
 * Whether this decision should be flagged `review-miss:candidate` (spec §6.4):
 * - shadow: a reviewer that ran at the original level found something serious, so the
 *   downgrade would have skipped it;
 * - applied with audit: the audit reviewers found something serious.
 */
export function isMissCandidate(
  downgradeReason: string,
  audit: boolean,
  steps: ReviewStep[],
): boolean {
  if (downgradeReason === "shadow") {
    return steps.some((s) => s.role !== "audit" && foundSomething(s, "high"));
  }
  if (downgradeReason === "applied" && audit) {
    return steps.some((s) => s.role === "audit" && foundSomething(s, "high"));
  }
  return false;
}
