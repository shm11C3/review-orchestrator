import { checkTitle, extractDecision } from "../core/decision.js";
import type { GitHubPort, RepoRef } from "../github/port.js";
import { CHECK_NAME, writeGate } from "./gate-write.js";

/** Earlier heads looked at; older ones were closed by the runs for the heads after them. */
const MAX_EARLIER_HEADS = 5;

export const SUPERSEDED_PREFIX = "Superseded by";

/** Names the pull request in an in-progress placeholder, which has no decision yet. */
export function placeholderMarker(number: number): string {
  return `<!-- review-orchestrator:placeholder:pr=${number} -->`;
}

/**
 * Close the `review-gate` left open on earlier heads of the pull request: a pending gate
 * stays `in_progress` while it waits, and a run cancelled by the next push never finishes
 * its placeholder, so without this every superseded commit keeps a gate that never ends.
 *
 * The conclusion is `cancelled`, never neutral or success: those satisfy a required check,
 * and the head can move back to an earlier commit (a force push), whose run then writes the
 * gate again. The summary, and with it the recorded decision, is kept, so a later head with
 * the same change can still take over its reviews. Completed gates are final results and
 * are left alone. Best effort: a failure here never fails the run.
 */
export async function closeSupersededGates(
  gh: GitHubPort,
  repo: RepoRef,
  number: number,
  headSha: string,
  log: (m: string) => void,
): Promise<void> {
  const short = headSha.slice(0, 7);
  try {
    const heads = (await gh.listEarlierHeads(repo, number, MAX_EARLIER_HEADS + 1))
      .filter((h) => h !== headSha)
      .slice(0, MAX_EARLIER_HEADS);
    for (const sha of heads) {
      const run = await gh.findCheckRun(repo, sha, CHECK_NAME);
      if (!run || run.status === undefined || run.status === "completed") continue;
      const decision = extractDecision(run.summary);
      // A commit can also be the head of another pull request (stacked pull requests), and
      // the check run belongs to the commit, not to a pull request: close only this one's.
      const ours = decision
        ? decision.pr === number
        : (run.summary ?? "").includes(placeholderMarker(number));
      if (!ours) continue;
      const was = decision ? checkTitle(decision) : (run.title ?? "Reviewing");
      await writeGate(
        gh,
        repo,
        {
          id: run.id,
          headSha: sha,
          name: CHECK_NAME,
          status: "completed",
          conclusion: "cancelled",
          title: `${SUPERSEDED_PREFIX} ${short} (was: ${was})`,
          summary:
            run.summary ??
            `review-orchestrator stopped reviewing \`${sha.slice(0, 7)}\`: \`${short}\` is reviewed instead.`,
        },
        {
          state: "error",
          description: `${SUPERSEDED_PREFIX} ${short}: the newer commit is reviewed instead`,
        },
        log,
      );
      log(`closed the review-gate of ${sha.slice(0, 7)}: superseded by ${short}`);
    }
  } catch (e) {
    log(`could not close the review-gate of earlier commits: ${(e as Error).message}`);
  }
}
