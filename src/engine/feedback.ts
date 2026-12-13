import { selfReviewReviewer } from "../adapters/self.js";
import { type FindingFeedback, isBot, USEFUL_REACTION, WRONG_REACTION } from "../core/feedback.js";
import type { GitHubPort, RepoRef } from "../github/port.js";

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
    return reviewer ? [{ id: r.id, reviewer }] : [];
  });
  if (reviews.length === 0) return [];

  const threads = new Map((await gh.listReviewThreads(repo, number)).map((t) => [t.commentId, t]));
  const counts = async (login: string): Promise<boolean> => {
    if (login === authorLogin) return true;
    let ok = permissions.get(login);
    if (ok === undefined) {
      ok = LABELLERS.has(await gh.getPermission(repo, login));
      permissions.set(login, ok);
    }
    return ok;
  };

  const out: FindingFeedback[] = [];
  for (const review of reviews) {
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
      });
    }
  }
  return out;
}
