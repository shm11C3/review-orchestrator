import {
  applyJob,
  type Job,
  mergeAfterRun,
  type PrState,
  type PullRequestQueue,
  prKey,
} from "./types.js";

type Processor = (state: PrState, schedule: (at: Date) => Promise<void>) => Promise<PrState>;

/**
 * In-process queue for a single Node process (spec §18.4): jobs for the same PR run one
 * at a time, and a PR can be run again later. State and timers are lost on restart; the
 * next webhook for the PR re-evaluates it.
 */
export class MemoryQueue implements PullRequestQueue {
  private readonly states = new Map<string, PrState>();
  private readonly chains = new Map<string, Promise<void>>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    private readonly process: Processor,
    private readonly opts: { now?: () => Date; log?: (m: string) => void } = {},
  ) {}

  async enqueue(job: Job): Promise<void> {
    const key = prKey(job.repo, job.number);
    const now = this.opts.now?.() ?? new Date();
    this.states.set(key, applyJob(this.states.get(key) ?? { clicks: [] }, job, now));
    this.run(key);
  }

  /** Resolves when every queued run has finished (tests and graceful shutdown). */
  async idle(): Promise<void> {
    await Promise.all(this.chains.values());
  }

  stop(): void {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
  }

  private run(key: string): void {
    const previous = this.chains.get(key) ?? Promise.resolve();
    const next = previous.then(async () => {
      const before = this.states.get(key);
      if (!before) return;
      try {
        const after = await this.process(before, (at) => this.schedule(key, at));
        // Jobs may have arrived while this ran; keep them (they also queued their own run).
        const merged = mergeAfterRun(before, after, this.states.get(key) ?? before);
        this.states.set(key, merged.state);
      } catch (e) {
        this.opts.log?.(`run for ${key} failed: ${(e as Error).message}`);
      }
    });
    this.chains.set(key, next);
    void next.finally(() => {
      if (this.chains.get(key) === next) this.chains.delete(key);
    });
  }

  private async schedule(key: string, at: Date): Promise<void> {
    const existing = this.timers.get(key);
    if (existing) clearTimeout(existing);
    const delay = Math.max(0, at.getTime() - (this.opts.now?.() ?? new Date()).getTime());
    const timer = setTimeout(() => {
      this.timers.delete(key);
      this.run(key);
    }, delay);
    // Do not keep the process alive only for a pending re-evaluation.
    if (typeof timer === "object" && "unref" in timer) timer.unref();
    this.timers.set(key, timer);
  }
}
