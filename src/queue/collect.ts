import * as v from "valibot";
import type { Decision } from "../core/types.js";
import type { GitHubPort, RepoRef } from "../github/port.js";
import { reviewResultSchema } from "./job.js";
import type { JobBoard, JobRecord } from "./port.js";

/**
 * Whether a good review is still not part of the decision: posting it failed, or another run
 * had claimed it and may have stopped. A result that can never be used does not count, nor does a
 * triage: a decision that stands without it does not ask for it again.
 */
function isLeft({ job, state, result }: JobRecord, d: Decision): boolean {
  if (state !== "done" || job.headSha !== d.headSha || job.policyHash !== d.policyHash)
    return false;
  const step = d.steps.find((s) => s.jobId === job.id);
  const waiting = step?.state === "triggered" || step?.timedOut === true;
  return waiting && v.is(reviewResultSchema, result);
}

/**
 * Picks up what the worker finished after the run that asked had ended (ADR 0032). A result
 * in the table raises no event on GitHub, so a scheduled run looks for them and handles
 * their pull requests again; `handle` then finds the results.
 */
export async function collectResults(o: {
  board: JobBoard;
  gh: Pick<GitHubPort, "getPull">;
  repo: RepoRef;
  /** Null when there was no decision to make. */
  handle: (number: number) => Promise<Decision | null>;
  log: (m: string) => void;
}): Promise<{ handled: number[]; failed: number[] }> {
  const byPull = new Map<number, JobRecord[]>();
  for (const r of await o.board.uncollected(o.repo)) {
    byPull.set(r.job.pr, [...(byPull.get(r.job.pr) ?? []), r]);
  }
  const handled: number[] = [];
  const failed: number[] = [];
  await Promise.all(
    [...byPull].map(async ([number, records]) => {
      try {
        const pull = await o.gh.getPull(o.repo, number);
        // A failed triage leaves nothing to collect: the gate already waits for a maintainer.
        const wanted =
          pull.state === "open" &&
          records.some(
            (r) =>
              r.job.headSha === pull.headSha && !(r.job.kind === "triage" && r.state === "failed"),
          );
        const decision = wanted ? await o.handle(number) : null;
        if (wanted) handled.push(number);
        for (const r of records) {
          // On a draft nothing is posted; the run that follows when it is ready does that.
          if (decision && !pull.draft && isLeft(r, decision)) {
            o.log(`#${number}: a result is not posted yet; the next run tries again`);
          } else {
            await o.board.markCollected(r.job.id);
          }
        }
      } catch (e) {
        // Not marked, so the next run tries again.
        failed.push(number);
        o.log(`could not collect the results for #${number}: ${(e as Error).message}`);
      }
    }),
  );
  return { handled, failed };
}
