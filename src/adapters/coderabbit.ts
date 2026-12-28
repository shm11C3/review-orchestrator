import type { ReviewStep } from "../core/types.js";
import type { ReviewInfo } from "../github/port.js";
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

/** The note of a step completed by that command; dropped when a newer review replaces it. */
const APPROVED_NOTE =
  /^approved by @\S+ with `@coderabbitai approve`; not requested again for this pull request(; )?/;

/**
 * CodeRabbit, started with an `@coderabbitai review` comment or a label, and observed
 * through the reviews it posts. It is requested until it has reviewed the pull request
 * once; from then on its latest review, on whichever head, is the result for every later
 * head, until it posts a newer one or a maintainer approves it. Auto review should be
 * disabled in .coderabbit.yaml once the orchestrator runs in enforce mode.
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
   * Whether a review only carries replies in inline threads: GitHub records CodeRabbit's
   * reply as a COMMENTED review with no body. It is not a review of the change.
   */
  private async isThreadReply(run: RunContext, review: ReviewInfo): Promise<boolean> {
    if (review.state !== "COMMENTED" || (review.body ?? "").trim() !== "") return false;
    const comments = await run.gh.listReviewComments(run.repo, run.ctx.number, review.id);
    return comments.length > 0 && comments.every((c) => c.inReplyToId !== undefined);
  }

  /**
   * CodeRabbit's latest review of the pull request, on any head. A passive step (shadow
   * mode) only observes, so it counts the current head alone.
   */
  private async latestReview(run: RunContext, step: ReviewStep): Promise<ReviewInfo | undefined> {
    const { gh, repo, ctx } = run;
    const reviews = (await gh.listReviews(repo, ctx.number))
      .filter((r) => r.userLogin === this.config.bot_login)
      .filter((r) => !step.passive || r.commitId === ctx.headSha)
      .toSorted((a, b) => (b.submittedAt ?? "").localeCompare(a.submittedAt ?? ""));
    for (const review of reviews) {
      if (!(await this.isThreadReply(run, review))) return review;
    }
    return undefined;
  }

  /**
   * The completed step that CodeRabbit's latest review and a maintainer's approval add up
   * to, or null when there is neither. An approval answers the reviews submitted before it,
   * not a newer one.
   */
  private async resultOf(
    run: RunContext,
    review: ReviewInfo | undefined,
    approval: { by: string; at: string } | null,
  ): Promise<StepUpdate | null> {
    const { gh, repo, ctx } = run;
    const answered = approval !== null && approval.at >= (review?.submittedAt ?? "");
    if (!review && !answered) return null;
    const onHead = review?.commitId === ctx.headSha;
    const reviewedHead = review && !onHead ? (review.commitId ?? undefined) : undefined;
    const count = () => gh.countReviewComments(repo, ctx.number, (review as ReviewInfo).id);
    if (approval && answered) {
      return {
        state: "completed",
        completedAt: run.now().toISOString(),
        severityUnknown: true,
        changesRequested: false,
        reviewedHead,
        approvalOnly: review ? undefined : true,
        ...(review ? { findingsCount: onHead ? await count() : undefined } : {}),
        note: `approved by @${approval.by} with \`@coderabbitai approve\`; not requested again for this pull request`,
      };
    }
    return {
      state: "completed",
      completedAt: review?.submittedAt ?? run.now().toISOString(),
      severityUnknown: true,
      reviewedHead,
      approvalOnly: undefined,
      findingsCount: await count(),
      ...(review?.state === "CHANGES_REQUESTED" ? { changesRequested: true } : {}),
    };
  }

  private async result(run: RunContext, step: ReviewStep): Promise<StepUpdate | null> {
    const approval = await this.maintainerApproval(run);
    return this.resultOf(run, await this.latestReview(run, step), approval);
  }

  async trigger(run: RunContext, step: ReviewStep, why?: string): Promise<StepUpdate> {
    const { gh, repo, ctx } = run;
    const now = run.now().toISOString();
    if (run.dryRun) return { state: "skipped", triggeredAt: now, note: "dry run: not triggered" };

    const known = await this.result(run, step);
    if (known) return { ...known, triggeredAt: now };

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
      // A review of the previous head often arrives while this run sleeps.
      const review = await this.latestReview(run, step);
      if (review) {
        const arrived = await this.resultOf(run, review, await this.maintainerApproval(run));
        if (arrived) return { ...arrived, triggeredAt: now };
      }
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
    const claimBody = [
      `Requested a CodeRabbit review ${how} for \`${ctx.headSha.slice(0, 7)}\`.`,
      ...(why ? [`Why: ${why}`] : []),
      marker,
    ].join("\n\n");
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

  /**
   * A completed step follows CodeRabbit's latest review, so a change request submitted
   * after an earlier comment-only review still reaches `block_on` (and a later approving or
   * comment review, or a maintainer's approval, clears it).
   */
  async refresh(run: RunContext, step: ReviewStep): Promise<StepUpdate> {
    if (step.state !== "completed") return {};
    const result = await this.result(run, step);
    if (!result) return {};
    const { completedAt: _completedAt, note, ...update } = result;
    const kept = note ? step.note || note : step.note?.replace(APPROVED_NOTE, "") || undefined;
    return { changesRequested: false, ...update, note: kept };
  }

  async observe(run: RunContext, step: ReviewStep): Promise<StepUpdate> {
    const { gh, repo, ctx } = run;
    if (step.state !== "triggered") return {};
    const since = step.triggeredAt ?? "1970-01-01T00:00:00Z";

    const result = await this.result(run, step);
    if (result) return result;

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
