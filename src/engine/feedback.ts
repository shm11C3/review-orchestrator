import { selfReviewReviewer } from "../adapters/self.js";
import { type FindingFeedback, isBot, USEFUL_REACTION, WRONG_REACTION } from "../core/feedback.js";
import { extractDecision } from "../core/decision.js";
import type { Level } from "../core/levels.js";
import type { GitHubPort, RepoRef } from "../github/port.js";
import { CHECK_NAME } from "./publish.js";

/** Permissions that make a user a collaborator whose label counts. */
const LABELLERS = new Set(["admin", "maintain", "write", "triage"]);

/**
 * Feedback on the inline comments the self reviewers posted on one pull request. Read-only.
 * Reviews are found by the self-review marker in their body, so superseded reviews (whose
 * comments are minimized but still carry reactions) are included. Review bodies are not
 * read: GitHub has no REST reactions endpoint for them.
 *
 * `permissions` caches collaborator lookups across pull requests.
 */
export async function collectFeedback(
  gh: GitHubPort,
  repo: RepoRef,
  number: number,
  authorLogin: string,
  permissions: Map<string, boolean> = new Map(),
): Promise<FindingFeedback[]> {
  const reviews = (await gh.listReviews(repo, number)).flatMap((r) => {
    const reviewer = selfReviewReviewer(r.body ?? "");
    return reviewer ? [{ id: r.id, reviewer, commitId: r.commitId }] : [];
  });
  if (reviews.length === 0) return [];

  const threads = new Map(
    (await gh.listReviewThreadStates(repo, number)).map((t) => [t.commentId, t]),
  );
  const counts = async (login: string): Promise<boolean> => {
    if (login === authorLogin) return true;
    let ok = permissions.get(login);
    if (ok === undefined) {
      ok = LABELLERS.has(await gh.getPermission(repo, login));
      permissions.set(login, ok);
    }
    return ok;
  };

  // The level a review was posted at comes from the decision recorded on its own head, so
  // findings from earlier heads are not attributed to the level of the latest replay.
  const levels = new Map<string, Level | undefined>();
  const levelAt = async (commitId: string | null, reviewer: string): Promise<Level | undefined> => {
    if (!commitId) return undefined;
    const key = `${commitId}:${reviewer}`;
    if (!levels.has(key)) {
      let level: Level | undefined;
      try {
        const d = extractDecision((await gh.findCheckRun(repo, commitId, CHECK_NAME))?.summary);
        const step = d?.steps.find((s) => s.reviewer === reviewer && s.state === "completed");
        if (d && step) level = step.role === "audit" ? d.rule.level : d.strategyLevel;
      } catch {
        level = undefined;
      }
      levels.set(key, level);
    }
    return levels.get(key);
  };

  const out: FindingFeedback[] = [];
  for (const review of reviews) {
    const level = await levelAt(review.commitId, review.reviewer);
    for (const c of await gh.listReviewComments(repo, number, review.id)) {
      let useful = 0;
      let wrong = 0;
      for (const x of await gh.listReviewCommentReactions(repo, c.id)) {
        if (x.content !== USEFUL_REACTION && x.content !== WRONG_REACTION) continue;
        if (isBot(x.userLogin, x.userType) || !(await counts(x.userLogin))) continue;
        if (x.content === USEFUL_REACTION) useful++;
        else wrong++;
      }
      const t = threads.get(c.id);
      out.push({
        reviewer: review.reviewer,
        commentId: c.id,
        path: t?.path ?? "",
        line: t?.line ?? null,
        useful,
        wrong,
        resolved: t?.isResolved ?? false,
        outdated: t?.isOutdated ?? false,
        ...(level ? { level } : {}),
      });
    }
  }
  return out;
}
