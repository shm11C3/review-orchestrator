import type { Policy, StrategyConfig } from "../policy/schema.js";
import type { RuleResult, TriageResult } from "./types.js";

/** Gate reason when only triage asked for a maintainer. */
export const TRIAGE_MAINTAINER_REASON = "maintainer required by triage";
/** Line in the check run summary next to the triage reasons. */
export const TRIAGE_MAINTAINER_NOTE = "Maintainer required by triage.";

export interface MaintainerRequirement {
  /** A maintainer must approve this change (rule, strategy, or triage). */
  required: boolean;
  /** Only triage asked for it: no rule and no strategy requires a maintainer. */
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
 * the strategy's `require_human`, or triage with `triage.require_human` on. Each source can
 * only add the requirement.
 */
export function maintainerRequirement(
  policy: Pick<Policy, "triage">,
  rule: Pick<RuleResult, "requireHuman">,
  strategy: StrategyConfig,
  triage: Pick<TriageResult, "ok" | "requiresMaintainer">,
): MaintainerRequirement {
  const fromConfig = rule.requireHuman || ("require_human" in strategy && strategy.require_human);
  const fromTriage = triageAsksForMaintainer(policy, triage);
  return { required: fromConfig || fromTriage, byTriage: fromTriage && !fromConfig };
}
