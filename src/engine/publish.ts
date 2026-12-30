import { NO_COMMENT_APPROVAL_RULES } from "../adapters/human.js";
import { checkTitle, renderSummary } from "../core/decision.js";
import { LEVELS } from "../core/levels.js";
import { maintainerRequirement } from "../core/maintainer.js";
import { strategyFor } from "../core/strategy.js";
import type { Decision, PullRequestContext } from "../core/types.js";
import type { CheckRunAction, GitHubPort, RepoRef } from "../github/port.js";
import type { Policy } from "../policy/schema.js";
import { CHECK_NAME, gateCompleted, statusForGate, writeGate } from "./gate-write.js";
import { syncApprovalGuidanceComment } from "./approval-guidance.js";
import { syncLevelRaisedComment } from "./level-raised.js";

export { CHECK_NAME };
export const MISS_CANDIDATE_LABEL = "review-miss:candidate";
export const APPROVE_ACTION: CheckRunAction = {
  label: "Approve",
  description: "Approve as a maintainer",
  identifier: "approve",
};
const BOT_REVIEW_MARKER = "<!-- review-orchestrator:bot-approval -->";

export interface PublishOptions {
  existingCheckId?: number;
  policy: Policy;
  /** Login the orchestrator acts as, e.g. "github-actions[bot]" or "<app-slug>[bot]". */
  botLogin?: string;
  /** Running as the GitHub App: show the Approve button while approval is missing. */
  buttonsAvailable?: boolean;
  log?: (m: string) => void;
}

function needsApproveButton(decision: Decision, policy: Policy, available: boolean): boolean {
  return (
    available &&
    policy.approval.human.includes("button") &&
    decision.gate.humanRequired &&
    !decision.gate.humanApproved &&
    !decision.gate.humanAtMerge
  );
}

/**
 * Why the bot must not approve this decision even though the gate passes, or null. A change
 * to the policy or to the reviewer/triage instructions is not bot-approved, unless
 * `approval.bot_approves_policy_changes` says so and a maintainer has approved the current
 * head commit. A change that needs a maintainer that has not approved (`require_human`, or
 * left to them at merge) is not either, unless `approval.bot_approves_require_human` says so:
 * the bot must not stand in for the human.
 */
export function botApprovalExclusion(decision: Decision, policy: Policy): string | null {
  if (decision.rule.matched.some((r) => NO_COMMENT_APPROVAL_RULES.has(r))) {
    // The bot only carries a maintainer's approval of this head to branch protection; it
    // never stands in for one here, whatever bot_approves_require_human says.
    if (!policy.approval.bot_approves_policy_changes) return "changes the policy or a prompt";
    if (decision.gate.humanApproved !== true) {
      return "changes the policy or a prompt, and no maintainer has approved it";
    }
    return null;
  }
  const strategy = strategyFor(policy, decision.strategyLevel);
  // A maintainer who already approved (review or button) is the human; the bot's approval
  // then only carries that approval to branch protection, as before.
  const needsHuman =
    decision.gate.humanAtMerge === true ||
    (maintainerRequirement(
      policy,
      decision.rule,
      strategy,
      decision.triage,
      decision.size,
      decision.modelsWithheld,
    ).required &&
      !decision.gate.humanApproved);
  if (needsHuman && !policy.approval.bot_approves_require_human) return "needs a maintainer";
  return null;
}

/**
 * The findings the approval goes past, one entry per reviewer. A step that ended unavailable
 * counts too: the findings it verified are posted on the pull request.
 */
function reportedFindings(decision: Decision): string[] {
  const byReviewer = new Map<string, string>();
  for (const s of decision.steps) {
    if (s.role === "audit" || (s.state !== "completed" && s.state !== "unavailable")) continue;
    // Steps of one reviewer share one review (`viaSample`), so the first one speaks for it.
    if (!s.findingsCount || byReviewer.has(s.reviewer)) continue;
    const details = [
      s.maxSeverity ? `highest severity: ${s.maxSeverity}` : "",
      s.reviewedHead ? `on ${s.reviewedHead.slice(0, 7)}` : "",
    ].filter(Boolean);
    byReviewer.set(
      s.reviewer,
      `${s.reviewer}: ${s.findingsCount}${details.length > 0 ? ` (${details.join(", ")})` : ""}`,
    );
  }
  return [...byReviewer.values()];
}

function botApprovalBody(decision: Decision): string {
  const g = decision.gate;
  const reviewed = decision.steps
    .filter((s) => s.role !== "audit" && s.state === "completed")
    .map((s) => s.reviewer);
  const humans = (g.approvals ?? []).map((a) => `@${a.by} (${a.method})`);
  const verdicts = decision.steps
    .filter((s) => s.role !== "audit" && s.state === "completed" && s.verdict)
    .map((s) => `${s.reviewer}: ${s.verdict}`);
  const findings = reportedFindings(decision);
  return [
    BOT_REVIEW_MARKER,
    `review-orchestrator: review level ${decision.resolution.finalLevel}, every requirement for this level is met.`,
    "",
    `- Reviews completed: ${reviewed.join(", ") || "none required"}`,
    ...(verdicts.length > 0 ? [`- Verdicts: ${verdicts.join(", ")}`] : []),
    ...(findings.length > 0
      ? [
          `- Findings reported: ${findings.join(", ")}. This approval does not mean they are resolved.`,
        ]
      : []),
    `- Maintainer approval: ${g.humanRequired ? humans.join(", ") || (g.humanAtMerge ? "decided at merge" : "required") : "not required"}`,
    `- Commit: ${decision.headSha}`,
  ].join("\n");
}

/**
 * Approve as the orchestrator once the gate passes, and withdraw that approval when the
 * gate no longer passes or the head moves (spec §17.2). Never runs in shadow mode.
 */
export async function syncBotApproval(
  gh: GitHubPort,
  repo: RepoRef,
  decision: Decision,
  policy: Policy,
  botLogin: string,
  log: (m: string) => void = () => {},
): Promise<void> {
  if (policy.approval.bot !== "when_gate_passes" || policy.mode !== "enforce") return;
  const ours = (await gh.listReviews(repo, decision.pr)).filter(
    (r) => r.userLogin === botLogin && r.state === "APPROVED",
  );
  const passing =
    decision.gate.conclusion === "success" && botApprovalExclusion(decision, policy) === null;
  for (const r of ours) {
    if (passing && r.commitId === decision.headSha) continue;
    try {
      await gh.dismissReview(
        repo,
        decision.pr,
        r.id,
        r.commitId === decision.headSha
          ? "review-orchestrator: requirements are no longer met."
          : "review-orchestrator: new commits were pushed.",
      );
    } catch (e) {
      // Dismissing can need extra rights on protected branches; report, do not fail.
      log(`could not dismiss approval ${r.id}: ${(e as Error).message}`);
    }
  }
  if (passing && !ours.some((r) => r.commitId === decision.headSha)) {
    await gh.createReview(repo, decision.pr, {
      event: "APPROVE",
      body: botApprovalBody(decision),
      commitId: decision.headSha,
    });
  }
}

export function labelsFor(decision: Decision): string[] {
  const labels = [`review:${decision.resolution.finalLevel}`];
  const { className, reason } = decision.resolution.downgrade;
  // Only decisions that count towards a class's record get its label (spec §6.4).
  if (className && (reason === "shadow" || reason === "applied")) {
    labels.push(`rv:class:${className}`);
  }
  if (decision.missCandidate) labels.push(MISS_CANDIDATE_LABEL);
  return labels;
}

/** Write the decision as the `review-gate` check run and sync labels (spec §5 step 7). */
export async function publish(
  gh: GitHubPort,
  repo: RepoRef,
  ctx: PullRequestContext,
  decision: Decision,
  opts: PublishOptions,
): Promise<number> {
  const wanted = labelsFor(decision);
  const staleReview = ctx.labels.filter(
    (l) => LEVELS.some((lv) => l === `review:${lv}`) && !wanted.includes(l),
  );
  for (const l of staleReview) await gh.removeLabel(repo, ctx.number, l);
  const already = new Set(ctx.labels);
  // Never re-add the candidate label after a maintainer resolved it.
  const resolved =
    ctx.labels.includes("review-miss") || ctx.labels.includes("review-miss:rejected");
  await gh.addLabels(
    repo,
    ctx.number,
    wanted.filter((l) => !already.has(l) && !(resolved && l === MISS_CANDIDATE_LABEL)),
  );

  // When triage raised the level, say why on the pull request, not only in the check.
  await syncLevelRaisedComment(gh, repo, ctx.number, decision, opts.botLogin, opts.log);

  await syncApprovalGuidanceComment(
    gh,
    repo,
    ctx.number,
    decision,
    opts.policy,
    opts.botLogin,
    opts.buttonsAvailable ?? false,
    opts.log,
  );

  const g = decision.gate;
  const buttons = opts.buttonsAvailable ?? false;
  const approveButton = needsApproveButton(decision, opts.policy, buttons);
  // GitHub shows a check run's action button only once the run has completed, so a gate
  // that waits for the Approve button keeps its completed action_required check run. The
  // commit status still says pending.
  const completed = gateCompleted(g) || approveButton;
  const id = await writeGate(
    gh,
    repo,
    {
      ...(opts.existingCheckId ? { id: opts.existingCheckId } : {}),
      headSha: decision.headSha,
      name: CHECK_NAME,
      status: completed ? "completed" : "in_progress",
      ...(completed
        ? { conclusion: g.conclusion as "success" | "neutral" | "action_required" }
        : {}),
      title: checkTitle(decision),
      summary: renderSummary(decision),
      // Always send the list when buttons are in use, so an approved check loses its button.
      ...(buttons ? { actions: approveButton ? [APPROVE_ACTION] : [] } : {}),
    },
    statusForGate(g),
    opts.log,
  );

  if (opts.botLogin) {
    await syncBotApproval(gh, repo, decision, opts.policy, opts.botLogin, opts.log);
  }
  return id;
}
