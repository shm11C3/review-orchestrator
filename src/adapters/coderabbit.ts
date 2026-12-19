import type { ReviewStep } from "../core/types.js";
import type { ReviewerConfig } from "../policy/schema.js";
import { hasWriteAccess, maintainersOf, selfApprovalEnabled } from "./human.js";
import type { ReviewerAdapter, RunContext, StepUpdate } from "./types.js";

type CodeRabbitConfig = Extract<ReviewerConfig, { adapter: "coderabbit" }>;

export const CODERABBIT_TRIGGER_MARKER = "review-orchestrator:coderabbit-trigger";

/**
 * CodeRabbit marks a comment with this when it skipped a review because of plan limits
 * (observed on real pull requests in 2026-11; the format is not documented, so it may
 * change).
 */
export const CODERABBIT_RATE_LIMIT_MARKER = "rate limited by coderabbit.ai";

/**
 * CodeRabbit's own command: resolve its comments and approve the pull request. Posting it
 * also wakes the orchestrator (see jobFromEvent and the workflow's reevaluate job), so a
 * step waiting for CodeRabbit completes.
 */
export const CODERABBIT_APPROVE_COMMAND = /^@coderabbitai\s+approve\s*$/im;

/**
 * CodeRabbit, started with an `@coderabbitai review` comment or a label, and observed
 * through the reviews it posts. Auto review should be disabled in .coderabbit.yaml once
 * the orchestrator runs in enforce mode.
 */
export class CodeRabbitReviewer implements ReviewerAdapter {
  readonly capabilities = {
    trigger: "comment",
    resultSource: "github_reviews",
    reportsSeverity: false,
    costHint: "quota",
  } as const;

  constructor(
    readonly id: string,
    private readonly config: CodeRabbitConfig,
  ) {}

  private marker(headSha: string): string {
    return `<!-- ${CODERABBIT_TRIGGER_MARKER}:${headSha} -->`;
  }

  /** Our trigger-marker comments for the head commit, oldest (lowest id) first. */
  private async markerComments(run: RunContext): Promise<{ id: number }[]> {
    const marker = this.marker(run.ctx.headSha);
    const comments = await run.gh.listIssueComments(run.repo, run.ctx.number);
    return comments
      .filter((c) => c.body.includes(marker))
      .flatMap((c) => (c.id === undefined ? [] : [{ id: c.id }]))
      .toSorted((a, b) => a.id - b.id);
  }

  /**
   * The latest `@coderabbitai approve` a maintainer with write access posted on the pull
   * request, on any of its heads. The author's own counts unless `approval.self` is never.
   */
  private async maintainerApproval(run: RunContext): Promise<{ by: string; at: string } | null> {
    const { gh, repo, ctx, policy } = run;
    const maintainers = maintainersOf(policy);
    if (maintainers.length === 0) return null;
    const author = ctx.author.login.toLowerCase();
    const candidates = (await gh.listIssueComments(repo, ctx.number))
      .filter((c) => CODERABBIT_APPROVE_COMMAND.test(c.body))
      .filter((c) => maintainers.includes(c.userLogin.toLowerCase()))
      .filter((c) => c.userLogin.toLowerCase() !== author || selfApprovalEnabled(policy))
      .toSorted((a, b) => b.createdAt.localeCompare(a.createdAt));
    for (const c of candidates) {
      if (await hasWriteAccess(gh, repo, c.userLogin)) {
        return { by: c.userLogin.toLowerCase(), at: c.createdAt };
      }
    }
    return null;
  }

  /**
   * A maintainer who approved CodeRabbit with `@coderabbitai approve` is done with it for this
   * pull request: later heads complete the step instead of asking CodeRabbit again. A review
   * CodeRabbit still posts on the head is followed (refresh), so `block_on` keeps working.
   */
  private async approvedByMaintainer(run: RunContext): Promise<StepUpdate | null> {
    const approval = await this.maintainerApproval(run);
    if (!approval) return null;
    // A review CodeRabbit already posted on this head still counts: the step is completed
    // here, before the gate is evaluated, and no refresh reads it in this run.
    const { gh, repo, ctx } = run;
    const onHead = (await gh.listReviews(repo, ctx.number))
      .filter((r) => r.userLogin === this.config.bot_login && r.commitId === ctx.headSha)
      .toSorted((a, b) => (b.submittedAt ?? "").localeCompare(a.submittedAt ?? ""))[0];
    return {
      state: "completed",
      completedAt: run.now().toISOString(),
      severityUnknown: true,
      ...(onHead
        ? {
            findingsCount: await gh.countReviewComments(repo, ctx.number, onHead.id),
            ...(onHead.state === "CHANGES_REQUESTED" ? { changesRequested: true } : {}),
          }
        : {}),
      note: `approved by @${approval.by} with \`@coderabbitai approve\`; not requested again for this pull request`,
    };
  }

  async trigger(run: RunContext, _step: ReviewStep): Promise<StepUpdate> {
    const { gh, repo, ctx } = run;
    const now = run.now().toISOString();
    if (run.dryRun) return { state: "skipped", triggeredAt: now, note: "dry run: not triggered" };

    const approved = await this.approvedByMaintainer(run);
    if (approved) return { ...approved, triggeredAt: now };

    // max_per_head: cheap early exit when earlier runs already requested enough reviews.
    if ((await this.markerComments(run)).length >= this.config.budget.max_per_head) {
      return { state: "triggered", triggeredAt: now, note: "already triggered for this commit" };
    }

    // Debounce: only trigger once the head commit has been quiet for a while.
    if (this.config.budget.debounce_seconds > 0) {
      const state = await run.debounce(this.config.budget.debounce_seconds);
      if (state === "superseded") {
        return { state: "skipped", note: "superseded by a newer commit before triggering" };
      }
      if (state === "wait") return { note: "waiting for more commits before triggering" };
      // Another run may have triggered while this one slept.
      if ((await this.markerComments(run)).length >= this.config.budget.max_per_head) {
        return { state: "triggered", triggeredAt: now, note: "already triggered for this commit" };
      }
    }

    // Claim, then reconcile. Concurrent runs for one pull request can pass the checks above
    // together, so each posts a marker comment and then lists the markers again: GitHub's
    // comment ids only grow, so the first `max_per_head` ids win and every other run backs off.
    // The claim mentions nobody, so a losing claim never reaches CodeRabbit; only the winner
    // then sends the request.
    const marker = this.marker(ctx.headSha);
    const how =
      this.config.trigger === "label"
        ? `with the \`${this.config.label}\` label`
        : "with a comment";
    const claimBody = `Requested a CodeRabbit review ${how} for \`${ctx.headSha.slice(0, 7)}\`.\n\n${marker}`;
    const claimId = await gh.createIssueComment(repo, ctx.number, claimBody);
    const winners = (await this.markerComments(run))
      .slice(0, this.config.budget.max_per_head)
      .map((c) => c.id);
    if (!winners.includes(claimId)) {
      try {
        await gh.deleteIssueComment(repo, claimId);
      } catch (e) {
        run.log(
          `coderabbit ${this.id}: could not delete a duplicate trigger comment: ${(e as Error).message}`,
        );
      }
      return { state: "triggered", triggeredAt: now, note: "already triggered for this commit" };
    }

    try {
      if (this.config.trigger === "label") {
        await gh.removeLabel(repo, ctx.number, this.config.label);
        await gh.addLabels(repo, ctx.number, [this.config.label]);
      } else {
        await gh.createIssueComment(repo, ctx.number, "@coderabbitai review");
      }
    } catch (e) {
      // No request went out: release the claim so a later run can try again.
      await gh.deleteIssueComment(repo, claimId).catch((err: unknown) => {
        run.log(
          `coderabbit ${this.id}: could not release the trigger claim: ${(err as Error).message}`,
        );
      });
      throw e;
    }
    return { state: "triggered", triggeredAt: run.now().toISOString() };
  }

  /** CodeRabbit's latest review that counts for this step, if any. */
  private async latestReview(run: RunContext, step: ReviewStep) {
    const { gh, repo, ctx } = run;
    const since = step.triggeredAt ?? "1970-01-01T00:00:00Z";
    const reviews = await gh.listReviews(repo, ctx.number);
    return reviews
      .filter((r) => r.userLogin === this.config.bot_login)
      .filter(
        (r) =>
          r.commitId === ctx.headSha ||
          (!step.passive && r.submittedAt !== null && r.submittedAt >= since),
      )
      .toSorted((a, b) => (b.submittedAt ?? "").localeCompare(a.submittedAt ?? ""))[0];
  }

  /**
   * A completed step follows CodeRabbit's latest review on the head, so a change request
   * submitted after an earlier comment-only review still reaches `block_on` (and a later
   * approving or comment review clears it).
   */
  async refresh(run: RunContext, step: ReviewStep): Promise<StepUpdate> {
    if (step.state !== "completed") return {};
    const review = await this.latestReview(run, step);
    if (!review) return {};
    return {
      findingsCount: await run.gh.countReviewComments(run.repo, run.ctx.number, review.id),
      changesRequested: review.state === "CHANGES_REQUESTED",
    };
  }

  async observe(run: RunContext, step: ReviewStep): Promise<StepUpdate> {
    const { gh, repo, ctx } = run;
    if (step.state !== "triggered") return {};
    const since = step.triggeredAt ?? "1970-01-01T00:00:00Z";

    const review = await this.latestReview(run, step);
    if (review) {
      const count = await gh.countReviewComments(repo, ctx.number, review.id);
      return {
        state: "completed",
        completedAt: review.submittedAt ?? run.now().toISOString(),
        findingsCount: count,
        severityUnknown: true,
        ...(review.state === "CHANGES_REQUESTED" ? { changesRequested: true } : {}),
      };
    }

    // Asked before the approval: nothing more is coming from CodeRabbit for this head.
    const approved = await this.approvedByMaintainer(run);
    if (approved) return approved;

    // CodeRabbit edits its summary comment in place, so its created_at predates the
    // limit. When we only observe its auto review (shadow), any marker on the PR counts;
    // after an explicit trigger, only replies posted since then do.
    const comments = await gh.listIssueComments(repo, ctx.number, step.passive ? undefined : since);
    const limited = comments.some(
      (c) => c.userLogin === this.config.bot_login && c.body.includes(CODERABBIT_RATE_LIMIT_MARKER),
    );
    if (limited)
      return { state: "unavailable", note: "CodeRabbit skipped the review (rate limited)" };
    return {};
  }
}
