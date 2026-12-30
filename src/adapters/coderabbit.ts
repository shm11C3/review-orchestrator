import type { ReviewStep } from "../core/types.js";
import type { ReviewInfo } from "../github/port.js";
import type { ReviewerConfig } from "../policy/schema.js";
import { hasWriteAccess, maintainersOf, selfApprovalEnabled } from "./human.js";
import type { ReviewerAdapter, RunContext, StepUpdate } from "./types.js";

type CodeRabbitConfig = Extract<ReviewerConfig, { adapter: "coderabbit" }>;

/**
 * CodeRabbit's own check run. It succeeds only for a commit it reviewed, and is `skipped`
 * when it only looked at whether earlier findings were addressed (observed in 2026-12).
 */
export const CODERABBIT_CHECK = { app: "coderabbitai", name: "CodeRabbit" } as const;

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
 * head, until it posts a newer one or a maintainer approves it. A step with `everyHead` is
 * requested for each head instead, and only a review of that head completes it (ADR 0035).
 * Auto review should be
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

  /**
   * For a step asked on every head: the completed step when CodeRabbit reviewed this very
   * head, else only whether its latest change request is still unanswered. An empty approval
   * is no proof of a review: CodeRabbit also posts one when a push addressed its findings or
   * a maintainer told it to approve. Its check run tells them apart.
   */
  private async headResult(run: RunContext): Promise<StepUpdate> {
    const { gh, repo, ctx } = run;
    const reviews: ReviewInfo[] = [];
    const all = (await gh.listReviews(repo, ctx.number))
      .filter((r) => r.userLogin === this.config.bot_login)
      .toSorted((a, b) => (b.submittedAt ?? "").localeCompare(a.submittedAt ?? ""));
    for (const r of all) if (!(await this.isThreadReply(run, r))) reviews.push(r);

    const latest = reviews[0];
    const approval = await this.maintainerApproval(run);
    const changesRequested =
      latest?.state === "CHANGES_REQUESTED" && (approval?.at ?? "") < (latest.submittedAt ?? "");

    const onHead = reviews.filter((r) => r.commitId === ctx.headSha);
    const written = onHead.find((r) => (r.body ?? "").trim() !== "");
    if (!written && (await this.headCheck(run))?.conclusion !== "success") {
      return { changesRequested };
    }
    return {
      state: "completed",
      completedAt: (written ?? onHead[0])?.submittedAt ?? run.now().toISOString(),
      severityUnknown: true,
      changesRequested,
      findingsCount: written ? await gh.countReviewComments(repo, ctx.number, written.id) : 0,
    };
  }

  private headCheck(run: RunContext) {
    const { app, name } = CODERABBIT_CHECK;
    return run.gh.findAppCheck(run.repo, run.ctx.headSha, app, name);
  }

  /**
   * Where some strategy asks on every push, CodeRabbit reviews each push of a labelled pull
   * request by itself. Elsewhere one review is enough, so the label goes once it is there.
   */
  private async dropLabel(run: RunContext, step: ReviewStep): Promise<void> {
    if (this.config.trigger !== "label" || step.everyHead || step.passive || run.dryRun) return;
    const everyPush = Object.values(run.policy.strategies).some(
      (s) => s?.type === "handoff" && s.fallback !== undefined,
    );
    if (!everyPush) return;
    try {
      await run.gh.removeLabel(run.repo, run.ctx.number, this.config.label);
    } catch (e) {
      run.log(`coderabbit ${this.id}: could not remove its label: ${(e as Error).message}`);
    }
  }

  private async result(run: RunContext, step: ReviewStep): Promise<StepUpdate | null> {
    const approval = await this.maintainerApproval(run);
    return this.resultOf(run, await this.latestReview(run, step), approval);
  }

  async trigger(run: RunContext, step: ReviewStep, why?: string): Promise<StepUpdate> {
    const now = run.now().toISOString();
    if (run.dryRun) return { state: "skipped", triggeredAt: now, note: "dry run: not triggered" };

    // An unanswered change request on an earlier commit holds the gate whoever reviews this one.
    let held: StepUpdate = {};
    if (step.everyHead) {
      held = await this.headResult(run);
      if (held.state === "completed") return { ...held, triggeredAt: now };
    } else {
      const known = await this.result(run, step);
      if (known) {
        if (run.ctx.labels.includes(this.config.label)) await this.dropLabel(run, step);
        return { ...known, triggeredAt: now };
      }
    }
    const update = await this.request(run, step, now, why);
    return { ...held, ...update };
  }

  private async request(
    run: RunContext,
    step: ReviewStep,
    now: string,
    why?: string,
  ): Promise<StepUpdate> {
    const { gh, repo, ctx } = run;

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
      if (step.everyHead) {
        const arrived = await this.headResult(run);
        if (arrived.state === "completed") return { ...arrived, triggeredAt: now };
      }
      const review = step.everyHead ? undefined : await this.latestReview(run, step);
      if (review) {
        const arrived = await this.resultOf(run, review, await this.maintainerApproval(run));
        if (arrived) return { ...arrived, triggeredAt: now };
      }
      // Another run may have triggered while this one slept.
      if ((await this.markerComments(run)).length >= this.config.budget.max_per_head) {
        return { state: "triggered", triggeredAt: now, note: "already triggered for this commit" };
      }
    }

    // CodeRabbit may have started on the push by itself; asking again would cost a review.
    if (step.everyHead) {
      const check = await this.headCheck(run);
      if (check && check.status !== "completed") {
        return { state: "triggered", triggeredAt: now, note: "already reviewing this commit" };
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
    if (step.everyHead) {
      const { completedAt, ...update } = await this.headResult(run);
      if (step.state === "completed" || update.state !== "completed") {
        const { state: _state, ...rest } = update;
        return rest;
      }
      return { ...update, completedAt, note: undefined, timedOut: undefined };
    }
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

    const held = step.everyHead ? await this.headResult(run) : {};
    const result = step.everyHead ? held : await this.result(run, step);
    if (result?.state === "completed") {
      await this.dropLabel(run, step);
      return result;
    }

    // CodeRabbit edits its summary comment in place, so its created_at predates the
    // limit. When we only observe its auto review (shadow), any marker on the PR counts;
    // after an explicit trigger, only replies posted since then do.
    const comments = await gh.listIssueComments(repo, ctx.number, step.passive ? undefined : since);
    const limited = comments.some(
      (c) => c.userLogin === this.config.bot_login && c.body.includes(CODERABBIT_RATE_LIMIT_MARKER),
    );
    if (limited)
      return {
        ...held,
        state: "unavailable",
        note: "CodeRabbit skipped the review (rate limited)",
      };
    return held;
  }
}
