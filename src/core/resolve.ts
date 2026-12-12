import type { DowngradeClass, Policy } from "../policy/schema.js";
import { compareLevel, type Level, maxLevel, shiftLevel } from "./levels.js";
import { deterministicUnit } from "./sampling.js";
import {
  type DowngradeOutcome,
  type PullRequestContext,
  type Resolution,
  type RuleResult,
  STAGES,
  type Stage,
  type TriageResult,
} from "./types.js";

export interface ResolveInput {
  ctx: PullRequestContext;
  policy: Policy;
  policyHash: string;
  rule: RuleResult;
  triage: TriageResult;
  checkers: Record<string, boolean>;
  /** Confirmed misses per class within the miss window (spec §6.4). */
  missCounts: Record<string, number>;
}

const STAGE_RANK: Record<Stage, number> = { off: 0, shadow: 1, sampled: 2, trusted: 3 };

/**
 * Automatic demotion: a confirmed miss lowers the class one stage, never below shadow,
 * so data keeps being collected. `mode: shadow` caps every class at shadow.
 */
export function effectiveStage(
  configured: Stage,
  confirmedMisses: number,
  mode: Policy["mode"],
): Stage {
  if (configured === "off") return "off";
  let stage: Stage = configured;
  if (confirmedMisses > 0 && stage !== "shadow") {
    stage = STAGES[STAGE_RANK[stage] - 1] as Stage;
  }
  if (mode === "shadow") return "shadow";
  return stage;
}

export function isAuthorEligible(ctx: PullRequestContext, policy: Policy): boolean {
  const authors = policy.downgrade?.authors;
  if (!authors) return false;
  if (authors.agents.includes(ctx.author.login) && !authors.bots.includes(ctx.author.login)) {
    return false;
  }
  if (ctx.author.isBot) return authors.bots.includes(ctx.author.login);
  return (authors.associations as readonly string[]).includes(ctx.author.association);
}

function outcome(
  reason: DowngradeOutcome["reason"],
  extra: Partial<DowngradeOutcome> = {},
): DowngradeOutcome {
  return {
    className: null,
    stage: null,
    effectiveStage: null,
    targetLevel: null,
    reason,
    ...extra,
  };
}

interface Candidate {
  cls: DowngradeClass;
  stage: Stage;
  target: Level;
}

/**
 * Decide the final level (spec §6.2).
 *
 * - The LLM may raise the level without evidence, and a raise always wins.
 * - A class with `requires` matches when every listed checker passed. This does not
 *   depend on the LLM, so evidence-backed downgrades are deterministic.
 * - A class with `requires: []` matches only when the LLM proposed a lower level; it
 *   exists to measure the model's own judgment.
 * - Lowering also needs an eligible author and a stage that allows it, and the floor and
 *   `max_steps` always bound how far a level can drop.
 * - When files were withheld from the model (`model_input.exclude`), that class does
 *   not match: the proposal came from a partial view. Raising still works.
 * - A failed triage proposes the rule level, so it never raises or lowers anything.
 */
export function resolveLevel(input: ResolveInput): Resolution {
  const { ctx, policy, rule, triage } = input;
  const ruleLevel = rule.level;
  const proposed = triage.ok ? triage.proposedLevel : ruleLevel;
  const keep = (d: DowngradeOutcome): Resolution => ({
    finalLevel: ruleLevel,
    applied: true,
    audit: false,
    downgrade: d,
  });

  if (compareLevel(proposed, ruleLevel) > 0) {
    return { ...keep(outcome("not_a_downgrade")), finalLevel: proposed };
  }

  const dg = policy.downgrade;
  if (!dg) return keep(outcome("not_a_downgrade"));

  const bound = maxLevel(rule.floor, shiftLevel(ruleLevel, -dg.max_steps));
  const llmWantsLower = compareLevel(proposed, ruleLevel) < 0;
  const below = (l: Level) => compareLevel(l, ruleLevel) < 0;
  const candidates: Candidate[] = [];
  // The model judged a partial view, so its lower proposal cannot be the only evidence.
  const partialView = (triage.withheldFiles ?? 0) > 0;
  let blockedByPartialView = false;

  for (const cls of dg.classes) {
    let target: Level | undefined;
    if (cls.requires.length > 0) {
      if (!cls.requires.every((r) => input.checkers[r] === true)) continue;
      // Lowest allowed level the bounds permit.
      target = cls.allowed_levels
        .filter((l) => compareLevel(l, bound) >= 0 && below(l))
        .toSorted(compareLevel)[0];
    } else if (llmWantsLower) {
      if (partialView) {
        blockedByPartialView = true;
        continue;
      }
      const t = maxLevel(proposed, bound);
      if (below(t) && cls.allowed_levels.includes(t)) target = t;
    }
    if (!target) continue;
    candidates.push({
      cls,
      target,
      stage: effectiveStage(cls.stage, input.missCounts[cls.name] ?? 0, policy.mode),
    });
  }

  if (candidates.length === 0) {
    if (!llmWantsLower) return keep(outcome("not_a_downgrade"));
    if (blockedByPartialView) return keep(outcome("model_input_withheld"));
    const t = maxLevel(proposed, bound);
    return below(t)
      ? keep(outcome("no_matching_class", { targetLevel: t }))
      : keep(outcome("blocked_by_floor"));
  }

  const best = candidates.toSorted(
    (a, b) =>
      STAGE_RANK[b.stage] - STAGE_RANK[a.stage] ||
      // Evidence-backed classes before the judgment-only class.
      b.cls.requires.length - a.cls.requires.length ||
      compareLevel(a.target, b.target) ||
      a.cls.name.localeCompare(b.cls.name),
  )[0] as Candidate;
  const base = {
    className: best.cls.name,
    stage: best.cls.stage,
    effectiveStage: best.stage,
    targetLevel: best.target,
  };

  if (!isAuthorEligible(ctx, policy)) return keep(outcome("author_not_eligible", base));

  switch (best.stage) {
    case "off":
      return keep(outcome("stage_off", base));
    case "shadow":
      return { ...keep(outcome("shadow", base)), applied: false };
    case "sampled":
    case "trusted": {
      const rate = best.stage === "sampled" ? dg.sampling.sampled_rate : dg.sampling.trusted_rate;
      const audit = deterministicUnit(ctx.headSha, input.policyHash, best.cls.name) < rate;
      return {
        finalLevel: best.target,
        applied: true,
        audit,
        downgrade: outcome("applied", base),
      };
    }
  }
}

/** Level whose strategy is run as the audit (the level before the downgrade). */
export function auditLevel(rule: RuleResult, resolution: Resolution): Level | null {
  return resolution.audit ? rule.level : null;
}
