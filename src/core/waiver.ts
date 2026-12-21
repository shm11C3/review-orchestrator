import type { Policy } from "../policy/schema.js";
import { matchesAny, pathsOf } from "./glob.js";
import { implicitRules } from "./rules.js";
import type { CommitInfo, HumanWaiver, PullRequestContext, RuleResult } from "./types.js";

const STAGE_ORDER = ["off", "shadow", "trusted"] as const;
type WaiverStage = (typeof STAGE_ORDER)[number];

const lowest = (a: WaiverStage, b: WaiverStage): WaiverStage =>
  STAGE_ORDER.indexOf(a) <= STAGE_ORDER.indexOf(b) ? a : b;

/** Matched rules that ask for a maintainer, in policy order. */
function humanRules(policy: Pick<Policy, "rules">, rule: Pick<RuleResult, "matched">) {
  const matched = new Set(rule.matched);
  return policy.rules.filter((r) => r.require_human && matched.has(r.name));
}

/**
 * Whether `waive_human` can apply at all, from the policy and the pull request only: some
 * matched rule asks for a maintainer and has a waiver. Callers fetch commits only then.
 */
export function waiverCandidate(policy: Pick<Policy, "rules">, rule: RuleResult): boolean {
  return rule.requireHuman && humanRules(policy, rule).some((r) => r.waive_human);
}

/**
 * Decide whether the rules' maintainer requirement is lifted for this pull request. Every
 * matched rule with `require_human` must have a waiver that lists the author and whose
 * checkers all pass, and every commit must be the author's own with a signature GitHub
 * verified. Anything missing keeps the requirement (fail closed). It never touches the
 * strategy's or triage's `require_human`, and implicit rules (policy and prompt files)
 * have no waiver.
 */
export function evaluateHumanWaiver(input: {
  policy: Policy;
  ctx: Pick<PullRequestContext, "author" | "files">;
  rule: RuleResult;
  checkers: Record<string, boolean>;
  commits: { commits: CommitInfo[]; truncated: boolean } | null;
}): HumanWaiver | undefined {
  const { policy, ctx, rule, checkers, commits } = input;
  if (!waiverCandidate(policy, rule)) return undefined;
  const rules = humanRules(policy, rule);
  // Implicit rules (triage and reviewer instruction files) are never waived. They are found
  // by path, not by name, so a configured rule that reuses their name cannot stand in.
  const implicit = implicitRules(policy).some((r) =>
    ctx.files.some((f) => pathsOf(f).some((p) => matchesAny(p, r.paths))),
  );
  const names = rules.map((r) => r.name);
  let stage: WaiverStage = "trusted";
  for (const r of rules) stage = lowest(stage, r.waive_human?.stage ?? "off");
  const out = (reason: HumanWaiver["reason"]): HumanWaiver => ({
    rules: names,
    stage,
    applied: reason === "applied",
    reason,
  });

  if (implicit || rules.some((r) => !r.waive_human)) return out("rule_without_waiver");
  if (stage === "off") return out("stage_off");
  const login = ctx.author.login;
  if (!ctx.author.isBot || rules.some((r) => !r.waive_human!.authors.includes(login))) {
    return out("author_not_listed");
  }
  if (rules.some((r) => r.waive_human!.requires.some((c) => checkers[c] !== true))) {
    return out("checker_failed");
  }
  if (
    !commits ||
    commits.truncated ||
    commits.commits.length === 0 ||
    commits.commits.some((c) => c.authorLogin !== login || !c.verified)
  ) {
    return out("commits_not_verified");
  }
  return out(stage === "trusted" ? "applied" : "shadow");
}
