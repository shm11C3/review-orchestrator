import type { StepUpdate } from "../src/adapters/types.js";
import type { Job, JobResult } from "../src/queue/job.js";
import type { Delivery, JobBoard, JobRecord, WorkerQueue } from "../src/queue/port.js";

/** The queue in memory, with the rules `AwsQueue` keeps with conditional writes. */
export class MemoryQueue implements JobBoard, WorkerQueue {
  records = new Map<string, JobRecord & { attempts: number; claimed?: true; collected?: true }>();
  posts = new Map<string, StepUpdate>();
  messages: Delivery[] = [];
  /** Delays asked for, in order. */
  delays: number[] = [];
  beats: (string | undefined)[] = [];
  status: Awaited<ReturnType<JobBoard["worker"]>> = null;
  private receipts = 0;
  /** Called when `receive` finds nothing. */
  onIdle: () => void = () => {};

  private push(body: string): void {
    this.messages.push({ body, receipt: `r${++this.receipts}` });
  }
  async submit(job: Job) {
    const old = this.records.get(job.id);
    if (old && old.state !== "failed") return old;
    const record = { job, state: "queued" as const, attempts: 0 };
    this.records.set(job.id, record);
    this.push(JSON.stringify(job));
    return record;
  }
  async get(id: string) {
    return this.records.get(id) ?? null;
  }
  async worker() {
    return this.status;
  }
  async claimPosting(id: string) {
    const r = this.records.get(id);
    if (!r || r.claimed) return false;
    r.claimed = true;
    return true;
  }
  async recordPosted(id: string, update: StepUpdate) {
    this.posts.set(id, update);
  }
  async posted(id: string) {
    return this.posts.get(id) ?? null;
  }
  async uncollected() {
    return [...this.records.values()].filter(
      (r) => (r.state === "done" || r.state === "failed") && !r.collected,
    );
  }
  async markCollected(id: string) {
    const r = this.records.get(id);
    if (r) r.collected = true;
  }
  async receive() {
    const m = this.messages.shift() ?? null;
    if (!m) this.onIdle();
    return m;
  }
  async start(id: string) {
    const r = this.records.get(id);
    if (r?.state === "running") return { status: "taken" as const };
    if (r?.state !== "queued") return { status: "finished" as const };
    r.state = "running";
    return { status: "started" as const, attempts: ++r.attempts };
  }
  async extend() {}
  async finish(id: string, outcome: { result: JobResult } | { error: string }) {
    const r = this.records.get(id);
    if (r) Object.assign(r, outcome, { state: "error" in outcome ? "failed" : "done" });
  }
  async retryLater(id: string, _receipt: string, seconds: number) {
    const r = this.records.get(id);
    if (!r) return;
    r.state = "queued";
    this.delays.push(seconds);
    this.push(JSON.stringify(r.job));
  }
  async putBack(job: Job, receipt: string, seconds: number) {
    const r = this.records.get(job.id);
    if (r) r.attempts--;
    await this.retryLater(job.id, receipt, seconds);
  }
  async remove() {}
  async heartbeat(paused?: string) {
    this.beats.push(paused);
    this.status = { seenAt: new Date(), ...(paused ? { paused } : {}) };
  }
}
