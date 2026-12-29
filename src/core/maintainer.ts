import type { Policy, StrategyConfig } from "../policy/schema.js";
import type { Level } from "./levels.js";
import type { ChangeSize, HumanWaiver, RuleResult, TriageResult } from "./types.js";

/** Gate reason when only triage asked for a maintainer. */
export const TRIAGE_MAINTAINER_REASON = "maintainer required by triage";
/** Line in the check run summary next to the triage reasons. */
export const TRIAGE_MAINTAINER_NOTE = "Maintainer required by triage.";

/** `triage.error` of a run that left triage out on purpose (`--no-llm`). */
export const TRIAGE_SKIPPED_ERROR = "triage skipped (--no-llm)";
/** Gate reason when triage failed at a level without a reviewer. */
export const LEVEL_NOT_JUDGED_REASON =
  "triage failed, so nobody checked whether this change needs a review";

/**
 * Whether the change would pass unread only because triage failed: the path rules give a
 * level without a reviewer, and the model that could have raised it did not answer
 * (ADR 0029). At a level with reviewers the change is still reviewed.
 */
export function levelNotJudged(
  policy: Pick<Policy, "triage">,
  strategy: StrategyConfig,
  triage: Pick<TriageResult, "ok" | "error">,
): boolean {
  return (
    policy.triage !== undefined &&
    strategy.type === "skip" &&
    !triage.ok &&
    triage.error !== TRIAGE_SKIPPED_ERROR
  );
}

export interface MaintainerRequirement {
  /** A maintainer must approve this change (rule, strategy, triage, or size). */
  required: boolean;
  /** Only triage's own answer asked for it, nothing else requires one. */
  byTriage: boolean;
}

/**
 * Whether triage asked for a maintainer and the policy lets it. A failed triage never does
 * (failures fall back toward the rules), and the flag can only add a maintainer.
 */
export function triageAsksForMaintainer(
  policy: Pick<Policy, "triage">,
  triage: Pick<TriageResult, "ok" | "requiresMaintainer">,
): boolean {
  return policy.triage?.require_human === true && triage.ok && triage.requiresMaintainer === true;
}

/**
 * The one place that decides whether a maintainer must approve: a rule's `require_human`,
 * the strategy's `require_human`, triage with `triage.require_human` on, a failed triage at a
 * level without a reviewer, or the size of the change (`require_human_above`). Each source
 * can only add the requirement.
 */
export function maintainerRequirement(
  policy: Pick<Policy, "triage">,
  rule: Pick<RuleResult, "requireHuman">,
  strategy: StrategyConfig,
  triage: Pick<TriageResult, "ok" | "requiresMaintainer" | "error">,
  size?: ChangeSize,
): MaintainerRequirement {
  const fromConfig =
    rule.requireHuman ||
    ("require_human" in strategy && strategy.require_human) ||
    levelNotJudged(policy, strategy, triage) ||
    size?.above !== undefined;
  const fromTriage = triageAsksForMaintainer(policy, triage);
  return { required: fromConfig || fromTriage, byTriage: fromTriage && !fromConfig };
}

/** What asks for a maintainer, from the decision and the policy only (no model text). */
export interface MaintainerSources {
  /** Matched rules with `require_human`. */
  rules: string[];
  /** The strategy's level when that strategy has `require_human`. */
  strategy?: Level;
  /** Triage asked for a maintainer and the policy lets it. */
  triage: boolean;
  /** Triage failed at a level without a reviewer (`levelNotJudged`). */
  levelNotJudged?: true;
  /** What of the change is above `require_human_above`. */
  size?: string;
}

export function maintainerSources(
  policy: Pick<Policy, "rules" | "strategies" | "triage">,
  d: {
    rule: Pick<RuleResult, "matched">;
    strategyLevel: Level;
    triage: TriageResult;
    humanWaiver?: HumanWaiver;
    size?: ChangeSize;
  },
): MaintainerSources {
  const waived = new Set(d.humanWaiver?.applied ? d.humanWaiver.rules : []);
  const matched = new Set(d.rule.matched.filter((r) => !waived.has(r)));
  const strategy = policy.strategies[d.strategyLevel];
  const byStrategy =
    strategy !== undefined && "require_human" in strategy && strategy.require_human === true;
  return {
    rules: policy.rules.filter((r) => r.require_human && matched.has(r.name)).map((r) => r.name),
    ...(byStrategy ? { strategy: d.strategyLevel } : {}),
    triage: triageAsksForMaintainer(policy, d.triage),
    ...(strategy && levelNotJudged(policy, strategy, d.triage) ? { levelNotJudged: true } : {}),
    ...(d.size?.above ? { size: d.size.above } : {}),
  };
}
