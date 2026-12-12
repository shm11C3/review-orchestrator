import type { ReviewStep } from "../core/types.js";
import type { ReviewerConfig } from "../policy/schema.js";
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

  async trigger(run: RunContext, _step: ReviewStep): Promise<StepUpdate> {
    const { gh, repo, ctx } = run;
    const now = run.now().toISOString();
    if (run.dryRun) return { state: "skipped", triggeredAt: now, note: "dry run: not triggered" };

    // max_per_head: count our earlier trigger comments for this head commit.
    const comments = await gh.listIssueComments(repo, ctx.number);
    const earlier = comments.filter((c) => c.body.includes(this.marker(ctx.headSha))).length;
    if (earlier >= this.config.budget.max_per_head) {
      return { state: "triggered", triggeredAt: now, note: "already triggered for this commit" };
    }

    // Debounce: only trigger once the head commit has been quiet for a while.
    if (this.config.budget.debounce_seconds > 0) {
      const state = await run.debounce(this.config.budget.debounce_seconds);
      if (state === "superseded") {
        return { state: "skipped", note: "superseded by a newer commit before triggering" };
      }
      if (state === "wait") return { note: "waiting for more commits before triggering" };
    }

    if (this.config.trigger === "label") {
      await gh.removeLabel(repo, ctx.number, this.config.label);
      await gh.addLabels(repo, ctx.number, [this.config.label]);
    } else {
      await gh.createIssueComment(
        repo,
        ctx.number,
        `@coderabbitai review\n\n${this.marker(ctx.headSha)}`,
      );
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
