import * as v from "valibot";
import type { ReviewStep } from "../core/types.js";
import type { LlmClient } from "../llm/client.js";
import { makeJob, type ReviewJobResult, reviewResultSchema } from "../queue/job.js";
import { type JobBoard, type JobRecord, workerReady } from "../queue/port.js";
import type { SelfReviewAnalysis, SelfReviewer } from "./self.js";
import type { ReviewerAdapter, RunContext, StepUpdate } from "./types.js";

/** Stands in for the model in the run that only posts: the worker is the one that calls it. */
export const workerOnlyClient = (model: string): LlmClient => ({
  id: "queue",
  model,
  generateJson: () => Promise.reject(new Error("this model runs on the worker")),
});

/**
 * An LLM review done by the worker (ADR 0032): `trigger` queues the job and `observe` posts
 * the result once it is there, as `local` would have posted its own.
 */
export class QueuedReviewer implements ReviewerAdapter {
  readonly id: string;
  readonly capabilities = {
    trigger: "api",
    resultSource: "api",
    reportsSeverity: true,
    costHint: "metered",
  } as const;

  constructor(
    private readonly local: SelfReviewer,
    private readonly board: JobBoard,
    private readonly waitMinutes: number,
  ) {
    this.id = local.id;
  }

  async trigger(run: RunContext): Promise<StepUpdate> {
    const at = run.now().toISOString();
    if (run.dryRun) {
      return { state: "skipped", triggeredAt: at, note: "dry run: LLM review not queued" };
    }
    if (!run.policyPath || !run.policyHash) throw new Error("the policy of this run is unknown");
    const job = makeJob({
      kind: "review",
      repo: run.repo,
      pr: run.ctx.number,
      headSha: run.ctx.headSha,
      policyPath: run.policyPath,
      policyHash: run.policyHash,
      reviewer: this.id,
      ...(run.botLogin ? { botLogin: run.botLogin } : {}),
    });
    await this.board.submit(job);
    return { state: "triggered", triggeredAt: at, jobId: job.id, note: "queued for the worker" };
  }

  async observe(run: RunContext, step: ReviewStep): Promise<StepUpdate> {
    if (!step.jobId) return {};
    const posted = await this.board.posted(step.jobId);
    if (posted) return posted;
    const record = await this.board.get(step.jobId);
    if (!record) return { state: "unavailable", note: "the worker's job is gone" };
    if (record.state === "failed") {
      return { state: "unavailable", note: `worker: ${record.error ?? "failed"}`.slice(0, 200) };
    }
    if (record.state !== "done") return {};
    const result = this.parse(run, record);
    if (!result) {
      return { state: "unavailable", note: "the worker's result does not have the right form" };
    }
    // Another run may be looking at the same result; one of them posts it.
    if (!(await this.board.claimPosting(step.jobId))) return {};
    const concluded = await this.local.conclude(
      run,
      await this.toAnalysis(run, result),
      step.triggeredAt ?? run.now().toISOString(),
      result.usage,
    );
    // Without a note of its own, "queued for the worker" must not stay.
    const update: StepUpdate = { ...concluded, note: concluded.note ?? "reviewed by the worker" };
    await this.board.recordPosted(step.jobId, update);
    return update;
  }

  /** Wait only while someone is there to do the work. */
  async waitUntil(run: RunContext, step: ReviewStep): Promise<Date | null> {
    if (!step.jobId || !step.triggeredAt) return null;
    if (!workerReady(await this.board.worker(), run.now())) return null;
    return new Date(Date.parse(step.triggeredAt) + this.waitMinutes * 60_000);
  }

  private parse(run: RunContext, { job, result }: JobRecord): ReviewJobResult | null {
    const same =
      job.kind === "review" &&
      job.reviewer === this.id &&
      job.pr === run.ctx.number &&
      job.headSha === run.ctx.headSha &&
      job.policyHash === run.policyHash;
    const parsed = v.safeParse(reviewResultSchema, result);
    return same && parsed.success ? parsed.output : null;
  }

  private async toAnalysis(run: RunContext, r: ReviewJobResult): Promise<SelfReviewAnalysis> {
    // A thread is continued only when it is this reviewer's own: the id is the worker's word.
    const threads = r.findings.some((f) => f.continues !== undefined)
      ? await this.local.openThreads(run)
      : new Map<number, never>();
    const guarded = r.findings.map(({ finding, continues }) => {
      const thread = continues === undefined ? undefined : threads.get(continues);
      return { finding, ...(thread ? { continues: thread } : {}) };
    });
    const read = r.readFiles ? new Set(r.readFiles) : undefined;
    return {
      summary: r.summary,
      guarded,
      findings: guarded.map((g) => g.finding),
      verdict: r.verdict,
      reason: r.reason,
      withheldPaths: this.local.withheldPaths(run),
      notes: r.notes,
      ...(r.unread ? { unread: r.unread } : {}),
      ...(read ? { readFiles: run.ctx.files.filter((f) => read.has(f.path)) } : {}),
    };
  }
}

/** What of an analysis goes back to the run that posts it. */
export function toJobResult(a: SelfReviewAnalysis, usage?: ReviewJobResult["usage"]) {
  return v.parse(reviewResultSchema, {
    summary: a.summary,
    findings: a.guarded.map(({ finding, continues }) => ({
      finding,
      ...(continues ? { continues: continues.rootCommentId } : {}),
    })),
    verdict: a.verdict,
    reason: a.reason,
    notes: a.notes.slice(0, 30).map((n) => n.slice(0, 500)),
    ...(a.unread ? { unread: { ...a.unread, names: a.unread.names.slice(0, 100) } } : {}),
    ...(a.readFiles ? { readFiles: a.readFiles.slice(0, 3000).map((f) => f.path) } : {}),
    ...(usage ? { usage } : {}),
  });
}
