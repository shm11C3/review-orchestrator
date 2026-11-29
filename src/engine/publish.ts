import { checkTitle, renderSummary } from "../core/decision.js";
import { LEVELS } from "../core/levels.js";
import type { Decision, PullRequestContext } from "../core/types.js";
import type { CheckRunAction, GitHubPort, RepoRef } from "../github/port.js";
import type { Policy } from "../policy/schema.js";

export const CHECK_NAME = "review-gate";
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
    !decision.gate.humanApproved
  );
}

function botApprovalBody(decision: Decision): string {
  const g = decision.gate;
  const reviewed = decision.steps
    .filter((s) => s.role !== "audit" && s.state === "completed")
    .map((s) => s.reviewer);
  const humans = (g.approvals ?? []).map((a) => `@${a.by} (${a.method})`);
  return [
    BOT_REVIEW_MARKER,
    `review-orchestrator: risk ${decision.resolution.finalLevel}, every requirement for this level is met.`,
    "",
    `- Reviews completed: ${reviewed.join(", ") || "none required"}`,
    `- Maintainer approval: ${g.humanRequired ? humans.join(", ") || "required" : "not required"}`,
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
  const passing = decision.gate.conclusion === "success";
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
  const labels = [`risk:${decision.resolution.finalLevel}`];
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
  const staleRisk = ctx.labels.filter(
    (l) => LEVELS.some((lv) => l === `risk:${lv}`) && !wanted.includes(l),
  );
  for (const l of staleRisk) await gh.removeLabel(repo, ctx.number, l);
  const already = new Set(ctx.labels);
  // Never re-add the candidate label after a maintainer resolved it.
  const resolved =
    ctx.labels.includes("review-miss") || ctx.labels.includes("review-miss:rejected");
  await gh.addLabels(
    repo,
    ctx.number,
    wanted.filter((l) => !already.has(l) && !(resolved && l === MISS_CANDIDATE_LABEL)),
  );

  const g = decision.gate;
  const completed = g.conclusion !== "pending";
  const buttons = opts.buttonsAvailable ?? false;
  const id = await gh.writeCheckRun(repo, {
    ...(opts.existingCheckId ? { id: opts.existingCheckId } : {}),
    headSha: decision.headSha,
    name: CHECK_NAME,
    status: completed ? "completed" : "in_progress",
    ...(completed ? { conclusion: g.conclusion as "success" | "neutral" | "action_required" } : {}),
    title: checkTitle(decision),
    summary: renderSummary(decision),
    // Always send the list when buttons are in use, so an approved check loses its button.
    ...(buttons
      ? { actions: needsApproveButton(decision, opts.policy, buttons) ? [APPROVE_ACTION] : [] }
      : {}),
  });

  if (opts.botLogin) {
    await syncBotApproval(gh, repo, decision, opts.policy, opts.botLogin, opts.log);
  }
  return id;
}
