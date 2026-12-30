import * as v from "valibot";
import type { TriageResult } from "../core/types.js";
import { type TriageJob, triageResultSchema } from "./job.js";
import { type JobBoard, workerReady } from "./port.js";

const POLL_MS = 5_000;

const failed = (error: string) => ({ ok: false, reasons: [], error });

/**
 * Triage by the worker. The level is needed before anything else, so this waits for the
 * answer, but only while the worker is running. Any failure is a failed triage: the level of
 * the path rules stands, and the next run asks again (ADR 0029).
 */
export async function triageOnWorker(o: {
  board: JobBoard;
  job: TriageJob;
  waitMinutes: number;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
}): Promise<Omit<TriageResult, "proposedLevel"> & Pick<Partial<TriageResult>, "proposedLevel">> {
  try {
    let record = await o.board.submit(o.job);
    // The count bounds the wait even if the clock does not move.
    for (let looks = (o.waitMinutes * 60_000) / POLL_MS; ; looks--) {
      if (record.state === "done") {
        const parsed = v.safeParse(triageResultSchema, record.result);
        return parsed.success
          ? { ok: true, ...parsed.output }
          : failed("the worker's triage result does not have the right form");
      }
      if (record.state === "failed") return failed(`worker: ${record.error ?? "failed"}`);
      if (!workerReady(await o.board.worker(), o.now())) {
        return failed("queued, but the worker is not running");
      }
      if (looks <= 0) return failed(`the worker gave no answer within ${o.waitMinutes} minutes`);
      await o.sleep(POLL_MS);
      record = (await o.board.get(o.job.id)) ?? record;
    }
  } catch (e) {
    return failed(`the queue is not available: ${(e as Error).message}`.slice(0, 300));
  }
}
