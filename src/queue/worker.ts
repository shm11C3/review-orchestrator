import * as v from "valibot";
import { type Job, type JobResult, jobSchema } from "./job.js";
import type { Delivery, WorkerQueue } from "./port.js";
import { JobRejected, ModelPaused } from "./work.js";

const LEASE_SECONDS = 15 * 60;
const EXTEND_MS = 5 * 60_000;
const HEARTBEAT_MS = 60_000;
const MAX_ATTEMPTS = 3;
const RETRY_SECONDS = 60;
/** How long the worker rests when the model cannot be used. */
export const PAUSE_MS = 15 * 60_000;
const AFTER_ERROR_MS = 30_000;

export interface WorkerOptions {
  queue: WorkerQueue;
  work: (job: Job) => Promise<JobResult>;
  /** Aborted to stop: the job in progress is finished first. */
  signal: AbortSignal;
  log: (m: string) => void;
  /** Resolves early when `signal` is aborted. */
  sleep: (ms: number) => Promise<void>;
}

const label = (job: Job) =>
  `${job.repo.owner}/${job.repo.repo}#${job.pr} ${job.kind === "review" ? job.reviewer : "triage"} (${job.headSha.slice(0, 7)})`;

/**
 * Takes one job at a time until it is stopped. It only connects outwards. A job is tried
 * three times; while the model cannot be used (the plan's limit) the job goes back and the
 * worker pauses, so nothing is lost and nothing else is billed.
 */
export async function runWorker(o: WorkerOptions): Promise<void> {
  let paused: string | undefined;
  const beat = () =>
    o.queue
      .heartbeat(paused)
      .catch((e: unknown) => o.log(`could not send a sign of life: ${(e as Error).message}`));
  await beat();
  const beating = setInterval(() => void beat(), HEARTBEAT_MS);
  try {
    while (!o.signal.aborted) {
      let delivery: Delivery | null;
      try {
        delivery = await o.queue.receive();
        if (!delivery) continue;
        paused = await handle(delivery);
      } catch (e) {
        o.log(`queue error: ${(e as Error).message}`);
        await o.sleep(AFTER_ERROR_MS);
        continue;
      }
      if (paused) {
        o.log(`paused for ${PAUSE_MS / 60_000} minutes: ${paused}`);
        await beat();
        await o.sleep(PAUSE_MS);
        paused = undefined;
        await beat();
      }
    }
  } finally {
    clearInterval(beating);
    // Runs that would wait for this worker need not find out by its silence.
    paused = "stopped";
    await beat();
  }

  /** Returns why the worker should pause, if it should. */
  async function handle({ body, receipt }: Delivery): Promise<string | undefined> {
    let job: Job;
    try {
      job = v.parse(jobSchema, JSON.parse(body));
    } catch {
      o.log("dropped a message that is not a job");
      await o.queue.remove(receipt);
      return undefined;
    }
    const start = await o.queue.start(job.id, LEASE_SECONDS);
    if (start.status !== "started") {
      if (start.status === "finished") await o.queue.remove(receipt);
      return undefined;
    }
    if (start.attempts > MAX_ATTEMPTS) {
      await o.queue.finish(job.id, { error: `the worker stopped ${MAX_ATTEMPTS} times on it` });
      await o.queue.remove(receipt);
      return undefined;
    }
    o.log(`${label(job)}: started${start.attempts > 1 ? ` (attempt ${start.attempts})` : ""}`);
    await o.queue.extend(job.id, receipt, LEASE_SECONDS);
    const extending = setInterval(() => {
      o.queue
        .extend(job.id, receipt, LEASE_SECONDS)
        .catch((e: unknown) => o.log(`could not extend the lease: ${(e as Error).message}`));
    }, EXTEND_MS);
    try {
      const result = await o.work(job);
      await o.queue.finish(job.id, { result });
      o.log(`${label(job)}: done`);
    } catch (e) {
      const message = (e as Error).message;
      if (e instanceof ModelPaused) {
        await o.queue.putBack(job, receipt, PAUSE_MS / 1000);
        return message;
      }
      o.log(`${label(job)}: ${message}`);
      if (!(e instanceof JobRejected) && start.attempts < MAX_ATTEMPTS) {
        await o.queue.retryLater(job.id, receipt, RETRY_SECONDS);
        return undefined;
      }
      await o.queue.finish(job.id, { error: message });
    } finally {
      clearInterval(extending);
    }
    await o.queue.remove(receipt);
    return undefined;
  }
}
