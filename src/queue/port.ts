import type { StepUpdate } from "../adapters/types.js";
import type { RepoRef } from "../github/port.js";
import type { Job, JobResult } from "./job.js";

export type JobState = "queued" | "running" | "done" | "failed";

export interface JobRecord {
  job: Job;
  state: JobState;
  /** As the worker wrote it. Untrusted: parse it with the schema of the job's kind. */
  result?: unknown;
  /** Why the job failed. */
  error?: string;
}

export interface WorkerStatus {
  seenAt: Date;
  /** Why the worker is not taking jobs, when it is up but paused. */
  paused?: string;
}

/**
 * What the run that asks for reviews needs of the queue. The worker can write job records,
 * so nothing in one is trusted; what the runs note about posting is kept out of its reach.
 */
export interface JobBoard {
  /** Queue a job, or return the one with the same id. A failed job is queued again. */
  submit(job: Job): Promise<JobRecord>;
  get(id: string): Promise<JobRecord | null>;
  worker(): Promise<WorkerStatus | null>;
  /** True for one caller only (until it gives up): that one posts the result. */
  claimPosting(id: string): Promise<boolean>;
  /** What posting the job's result gave, once a run has posted it. */
  posted(id: string): Promise<StepUpdate | null>;
  recordPosted(id: string, update: StepUpdate): Promise<void>;
  /** Finished jobs of the repository that `markCollected` has not seen. */
  uncollected(repo: RepoRef): Promise<JobRecord[]>;
  markCollected(id: string): Promise<void>;
}

/** A job as the queue delivered it. */
export interface Delivery {
  /** The message text; not parsed or checked. */
  body: string;
  /** Identifies this delivery to `extend`, `retryLater` and `remove`. */
  receipt: string;
}

/** What the worker needs of the queue. */
export interface WorkerQueue {
  /** Waits a while for a job; null when none came. */
  receive(): Promise<Delivery | null>;
  /**
   * Take the job for `leaseSeconds`. `taken`: another delivery of it is being worked on.
   * `attempts` counts how often it was started, this time included.
   */
  start(
    id: string,
    leaseSeconds: number,
  ): Promise<{ status: "started"; attempts: number } | { status: "taken" | "finished" }>;
  /** Keep the job and its message for `leaseSeconds` more. */
  extend(id: string, receipt: string, leaseSeconds: number): Promise<void>;
  finish(id: string, outcome: { result: JobResult } | { error: string }): Promise<void>;
  /** Hand the job back, to be delivered again after `seconds`. */
  retryLater(id: string, receipt: string, seconds: number): Promise<void>;
  /** As `retryLater`, but it does not count as an attempt. */
  putBack(job: Job, receipt: string, seconds: number): Promise<void>;
  remove(receipt: string): Promise<void>;
  heartbeat(paused?: string): Promise<void>;
}

/** The worker counts as running for this long after its last sign of life. */
export const WORKER_ALIVE_MS = 3 * 60_000;

export function workerReady(status: WorkerStatus | null, now: Date): boolean {
  return (
    status !== null && !status.paused && now.getTime() - status.seenAt.getTime() < WORKER_ALIVE_MS
  );
}
