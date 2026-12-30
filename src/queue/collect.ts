import type { GitHubPort, RepoRef } from "../github/port.js";
import type { JobBoard, JobRecord } from "./port.js";

/**
 * Picks up what the worker finished after the run that asked had ended (ADR 0032). A result
 * in the table raises no event on GitHub, so a scheduled run looks for them and handles
 * their pull requests again; `handle` then finds the results.
 */
export async function collectResults(o: {
  board: JobBoard;
  gh: Pick<GitHubPort, "getPull">;
  repo: RepoRef;
  handle: (number: number) => Promise<void>;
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
        if (wanted) {
          await o.handle(number);
          handled.push(number);
        }
        for (const r of records) await o.board.markCollected(r.job.id);
      } catch (e) {
        // Not marked, so the next run tries again.
        failed.push(number);
        o.log(`could not collect the results for #${number}: ${(e as Error).message}`);
      }
    }),
  );
  return { handled, failed };
}
