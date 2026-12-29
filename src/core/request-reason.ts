import { code } from "./markdown.js";
import type { Decision, ReviewStep } from "./types.js";

const names = (steps: ReviewStep[]): string =>
  [...new Set(steps.map((s) => s.reviewer))].map(code).join(", ");

const isDead = (s: ReviewStep): boolean => s.state === "unavailable" || s.state === "failed";

/** What the step before a cascade step did that moved the chain on (see `advance`). */
function escalatedBy(prev: ReviewStep): string {
  if (isDead(prev)) return `${names([prev])} could not complete its review`;
  if (prev.reviewedHead !== undefined && !prev.findingsCount)
    return `${names([prev])} reviewed an earlier commit`;
  if (prev.unread) return `${names([prev])} could not read the whole diff`;
  // Severity first, as in `escalates`; without one, any finding moves the chain on.
  if (prev.maxSeverity)
    return `${names([prev])} reported a finding of ${prev.maxSeverity} severity`;
  return `${names([prev])} reported findings`;
}

/**
 * Why the plan starts this step now, as one sentence for the pull request. Built from the
 * policy's names, levels and step states only, never from model output.
 */
export function requestReason(
  d: Pick<Decision, "strategyLevel" | "sampled">,
  steps: ReviewStep[],
  index: number,
): string {
  const step = steps[index] as ReviewStep;
  const level = d.strategyLevel;
  switch (step.role) {
    case "primary":
      return `the ${level} strategy includes this review.`;
    case "sample": {
      const share = d.sampled
        ? ` (${Math.round(d.sampled.rate * 1000) / 10}% of ${level} pull requests)`
        : "";
      return `picked for a sampled second review${share}, whatever the other reviews find.`;
    }
    case "cascade": {
      const prev = steps
        .slice(0, index)
        .findLast((s) => (s.role === "primary" || s.role === "cascade") && s.state !== "skipped");
      const next = `the ${level} strategy asks this reviewer next`;
      return prev ? `${escalatedBy(prev)}, so ${next}.` : `${next}.`;
    }
    case "fallback": {
      const dead = steps.filter((s) => (s.role === "primary" || s.role === "cascade") && isDead(s));
      return dead.length > 0
        ? `${names(dead)} could not complete the review, so this reviewer stands in.`
        : `this reviewer stands in for the ${level} review.`;
    }
    case "audit":
      return `the review level was lowered to ${level}; this audit checks what that would miss.`;
  }
}
