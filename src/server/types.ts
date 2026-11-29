import type { ButtonClick } from "../adapters/human.js";
import type { RepoRef } from "../github/port.js";

/** One unit of work: re-evaluate a pull request. */
export interface Job {
  repo: RepoRef;
  installationId: number;
  number: number;
  /** Head commit from the event, when the event says (pull_request events). */
  headSha?: string;
  /** An Approve-button click, when the event is one. */
  click?: ButtonClick;
  /** Webhook event and action, for logs. */
  reason: string;
}

/** Small per-PR state kept by the runtime between runs (spec §18.4). */
export interface PrState {
  repo?: RepoRef;
  installationId?: number;
  number?: number;
  /** Last head commit seen, and when it was first seen (for the debounce). */
  headSha?: string;
  headSeenAt?: string;
  /** Approve-button clicks not yet folded into a decision. */
  clicks: ButtonClick[];
  /** Incremented by every job, to tell whether new work arrived during a run. */
  version?: number;
}

/**
 * What a runtime provides: run jobs for the same PR one at a time, and run a PR again at
 * a later time. Node keeps this in memory; Cloudflare uses one Durable Object per PR.
 */
export interface PullRequestQueue {
  enqueue(job: Job): Promise<void>;
}

export function prKey(repo: RepoRef, number: number): string {
  return `${repo.owner}/${repo.repo}#${number}`.toLowerCase();
}

/** Fold a new job into the PR's state. */
export function applyJob(state: PrState, job: Job, now: Date): PrState {
  const next: PrState = {
    ...state,
    repo: job.repo,
    installationId: job.installationId,
    number: job.number,
    clicks: [...state.clicks],
  };
  if (job.headSha && job.headSha !== state.headSha) {
    next.headSha = job.headSha;
    next.headSeenAt = now.toISOString();
    // Clicks are bound to a commit; older ones can never count again.
    next.clicks = next.clicks.filter((c) => c.headSha === job.headSha);
  }
  if (job.click) next.clicks.push(job.click);
  next.version = (state.version ?? 0) + 1;
  return next;
}

const clickKey = (c: ButtonClick) => `${c.by}|${c.headSha}|${c.at}`;

/**
 * Combine the result of a run with jobs that arrived while it ran. `before` is the state
 * the run started from, `after` what it returned, `latest` the stored state now. Only the
 * clicks the run consumed are dropped; anything newer is kept.
 */
export function mergeAfterRun(
  before: PrState,
  after: PrState,
  latest: PrState,
): { state: PrState; newWork: boolean } {
  const kept = new Set(after.clicks.map(clickKey));
  const consumed = new Set(before.clicks.map(clickKey).filter((k) => !kept.has(k)));
  return {
    state: {
      ...latest,
      headSha: latest.headSha ?? after.headSha,
      headSeenAt: latest.headSeenAt ?? after.headSeenAt,
      clicks: latest.clicks.filter((c) => !consumed.has(clickKey(c))),
    },
    newWork: (latest.version ?? 0) !== (before.version ?? 0),
  };
}
