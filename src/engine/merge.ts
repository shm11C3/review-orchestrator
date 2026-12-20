import { checkTitle, extractDecision, renderSummary } from "../core/decision.js";
import type { Decision, MergeRecord, ReviewVerdict } from "../core/types.js";
import type { GitHubPort, RepoRef } from "../github/port.js";
import { gateCompleted } from "./gate-write.js";
import { CHECK_NAME } from "./publish.js";

export interface RecordMergeOptions {
  gh: GitHubPort;
  repo: RepoRef;
  number: number;
  /** Login of whoever merged. */
  by: string;
  /** When it was merged (ISO 8601). */
  at: string;
  log?: (m: string) => void;
}

/**
 * For a `closed` pull request event: who merged and when, or "ignore" when it was closed
 * without merging. Null for every other event.
 */
export function mergeFromEvent(
  name: string,
  payload: Record<string, unknown>,
): { by: string; at: string } | "ignore" | null {
  if (name !== "pull_request" && name !== "pull_request_target") return null;
  if (payload.action !== "closed") return null;
  const pr = payload.pull_request as
    | { merged?: boolean; merged_at?: string | null; merged_by?: { login?: string } | null }
    | undefined;
  if (!pr?.merged) return "ignore";
  return {
    by: pr.merged_by?.login ?? "unknown",
    at: pr.merged_at ?? new Date().toISOString(),
  };
}

/** Each reviewer's verdict; the worst one when a reviewer has several steps. */
function verdictsOf(decision: Decision): Record<string, ReviewVerdict> {
  const out: Record<string, ReviewVerdict> = {};
  for (const s of decision.steps) {
    if (s.role === "audit" || s.state !== "completed" || !s.verdict) continue;
    if (out[s.reviewer] !== "request_changes") out[s.reviewer] = s.verdict;
  }
  return out;
}

/**
 * Record that a pull request was merged, in the decision log of its `review-gate` check run
 * (ADR 0016). It only reads the decision that is already there: it re-evaluates nothing,
 * triggers no reviewer and calls no LLM, and it leaves the check's conclusion as it is.
 * Returns null, quietly, when there is no earlier decision or the merge is already recorded.
 */
export async function recordMerge(opts: RecordMergeOptions): Promise<Decision | null> {
  const { gh, repo } = opts;
  const log = opts.log ?? (() => {});
  const pull = await gh.getPull(repo, opts.number);
  const existing = await gh.findCheckRun(repo, pull.headSha, CHECK_NAME);
  const previous = extractDecision(existing?.summary);
  if (!existing || !previous) {
    log(`PR #${opts.number} merged without a ${CHECK_NAME} decision; nothing to record`);
    return null;
  }
  if (previous.merge) return null;
  const merge: MergeRecord = {
    by: opts.by,
    at: opts.at,
    gateConclusion: previous.gate.conclusion,
    verdicts: verdictsOf(previous),
  };
  const updated: Decision = { ...previous, merge };
  const completed = gateCompleted(updated.gate);
  await gh.writeCheckRun(repo, {
    id: existing.id,
    headSha: updated.headSha,
    name: CHECK_NAME,
    status: completed ? "completed" : "in_progress",
    ...(completed
      ? { conclusion: updated.gate.conclusion as "success" | "neutral" | "action_required" }
      : {}),
    title: checkTitle(updated),
    summary: renderSummary(updated),
  });
  return updated;
}
