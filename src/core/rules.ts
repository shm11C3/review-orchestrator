import type { Policy } from "../policy/schema.js";
import { matchesAny, pathsOf } from "./glob.js";
import { type Level, maxLevel } from "./levels.js";
import type { PullRequestContext, RuleResult } from "./types.js";

/**
 * Path-based review-level rules (spec §8). Per file, the strictest matching rule wins; a file
 * with no matching rule gets `default_level`. The PR's level and floor are the maximum
 * over files, and `require_human` is OR-ed. A truncated file list is treated as
 * unknown changes, so it can never lower the result.
 */
/**
 * Files that change how decisions are made are judged like the policy itself, whether or
 * not the policy has a rule for them.
 */
export function implicitRules(policy: Policy): Policy["rules"] {
  const hasHuman = Object.values(policy.reviewers).some((r) => r.adapter === "human");
  const rule = (name: string, paths: string[]): Policy["rules"][number] => ({
    name,
    paths,
    level: "L4",
    floor: "L4",
    require_human: hasHuman,
  });
  const out: Policy["rules"] = [];
  const triagePath = policy.triage?.prompt?.instructions_path;
  if (triagePath) out.push(rule("triage-instructions", [triagePath]));
  const reviewerPaths = reviewerInstructionPaths(policy);
  if (reviewerPaths.length > 0) out.push(rule("reviewer-instructions", reviewerPaths));
  return out;
}

/** Distinct `instructions_path` files of the LLM reviewers, in policy order. */
export function reviewerInstructionPaths(policy: Policy): string[] {
  const paths = new Set<string>();
  for (const r of Object.values(policy.reviewers)) {
    if ("prompt" in r && r.prompt?.instructions_path) paths.add(r.prompt.instructions_path);
  }
  return [...paths];
}

export function evaluateRules(ctx: PullRequestContext, policy: Policy): RuleResult {
  const rules = [...policy.rules, ...implicitRules(policy)];
  const matched = new Set<string>();
  let level: Level = "L0";
  let floor: Level = "L0";
  let requireHuman = false;
  let unmatchedFiles = 0;

  if (ctx.files.length === 0 || ctx.filesTruncated) {
    level = policy.default_level;
  }

  for (const file of ctx.files) {
    const paths = pathsOf(file);
    const hits = rules.filter((r) => paths.some((p) => matchesAny(p, r.paths)));
    if (hits.length === 0) {
      unmatchedFiles++;
      level = maxLevel(level, policy.default_level);
      continue;
    }
    for (const r of hits) {
      matched.add(r.name);
      level = maxLevel(level, r.level);
      if (r.floor) floor = maxLevel(floor, r.floor);
      requireHuman ||= r.require_human;
    }
  }

  return { level, floor, matched: [...matched].toSorted(), requireHuman, unmatchedFiles };
}
