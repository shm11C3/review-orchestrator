import type { Policy, StrategyConfig } from "../policy/schema.js";
import { compareLevel, type Level } from "./levels.js";
import { deterministicUnit } from "./sampling.js";
import {
  type GateConclusion,
  type HumanApproval,
  type GateState,
  type ReviewStep,
  type Severity,
  severityAtLeast,
} from "./types.js";

export function strategyFor(policy: Policy, level: Level): StrategyConfig {
  const s = policy.strategies[level];
  if (!s) throw new Error(`no strategy for ${level}`);
  return s;
}

function step(reviewer: string, role: ReviewStep["role"]): ReviewStep {
  return { reviewer, role, state: "planned" };
}

export interface SampleKey {
  /** Full repository name, "owner/name". */
  repo: string;
  pr: number;
}

/**
 * The sampled second review for this pull request, or null. The choice depends on the
 * repository, the pull request number and the level only, so every head commit of a pull
 * request gets the same answer.
 */
export function sampleFor(
  policy: Policy,
  level: Level,
  key: SampleKey | undefined,
): { reviewers: string[]; rate: number } | null {
  const s = strategyFor(policy, level);
  if (!key || !("sample" in s) || !s.sample) return null;
  const { reviewers, rate } = s.sample;
  if (!(deterministicUnit(key.repo, String(key.pr), level, "sample") < rate)) return null;
  return { reviewers: [...reviewers], rate };
}

/**
 * Initial review steps for a strategy. Cascade and fallback steps start dormant and are
 * only triggered by `advance`. Audit steps run the strategy of the pre-downgrade level.
 */
export function planSteps(
  policy: Policy,
  level: Level,
  auditLevel: Level | null,
  sampleKey?: SampleKey,
): ReviewStep[] {
  const s = strategyFor(policy, level);
  const steps: ReviewStep[] = [];
  if (s.type === "review") {
    for (const r of s.reviewers) steps.push(step(r, "primary"));
  } else if (s.type === "cascade" || s.type === "handoff") {
    s.reviewers.forEach((r, i) => {
      steps.push(step(r, i === 0 ? "primary" : "cascade"));
    });
  }
  if (s.type === "handoff" && s.fallback) {
    // Its review satisfies the gate at every level, like a second reviewer's (ADR 0035).
    (steps[0] as ReviewStep).everyHead = true;
    steps.push(step(s.fallback, "cascade"));
  } else if ("fallback" in s && s.fallback) steps.push(step(s.fallback, "fallback"));
  // A sample reviewer that is also a cascade or fallback reviewer still gets its own step:
  // the sample means it reviews this pull request whatever the cascade decides.
  const sampled = sampleFor(policy, level, sampleKey);
  if (sampled) {
    const primaries = new Set(steps.filter((x) => x.role === "primary").map((x) => x.reviewer));
    for (const r of new Set(sampled.reviewers)) {
      if (!primaries.has(r)) steps.push(step(r, "sample"));
    }
  }

  if (auditLevel) {
    const a = strategyFor(policy, auditLevel);
    const auditReviewers = a.type === "skip" ? [] : a.reviewers;
    const already = new Set(steps.filter((x) => x.role !== "fallback").map((x) => x.reviewer));
    for (const r of auditReviewers) {
      if (!already.has(r)) steps.push(step(r, "audit"));
    }
  }
  return steps;
}

const isOpen = (s: ReviewStep) => s.state === "planned" || s.state === "triggered";
const isDead = (s: ReviewStep) => s.state === "unavailable" || s.state === "failed";
/** Completed by a review of this very head, not one carried from an earlier commit. */
const reviewedThisHead = (s: ReviewStep) =>
  s.state === "completed" && s.reviewedHead === undefined && !s.approvalOnly;

function escalates(s: ReviewStep, min: Severity): boolean {
  if (isDead(s)) return true;
  if (s.state !== "completed") return false;
  // What this reviewer did not read, the next one may.
  if (s.unread) return true;
  if (s.maxSeverity) return severityAtLeast(s.maxSeverity, min);
  // A reviewer that cannot report severity escalates on any finding.
  return Boolean(s.severityUnknown && (s.findingsCount ?? 0) > 0);
}

/**
 * Move the plan forward: returns the updated steps and the indexes to trigger now.
 * Pure: the caller triggers the reviewers and writes their observations back.
 */
export function advance(
  steps: ReviewStep[],
  strategy: StrategyConfig,
): { steps: ReviewStep[]; toTrigger: number[] } {
  const next = steps.map((s) => ({ ...s }));
  const toTrigger: number[] = [];

  next.forEach((s, i) => {
    if (
      s.state === "planned" &&
      (s.role === "primary" || s.role === "audit" || s.role === "sample")
    )
      toTrigger.push(i);
  });

  if (strategy.type === "cascade") {
    const chain = next
      .map((s, i) => ({ s, i }))
      .filter(({ s }) => s.role === "primary" || s.role === "cascade");
    for (let k = 0; k < chain.length - 1; k++) {
      const cur = chain[k]?.s as ReviewStep;
      const nxt = chain[k + 1] as { s: ReviewStep; i: number };
      if (cur.state === "skipped") {
        if (nxt.s.state === "planned") nxt.s.state = "skipped";
        continue;
      }
      if (isOpen(cur)) break;
      if (nxt.s.state !== "planned") continue;
      if (escalates(cur, strategy.escalate_on.min_severity)) {
        toTrigger.push(nxt.i);
      } else {
        nxt.s.state = "skipped";
      }
    }
  }

  if (strategy.type === "handoff") {
    const first = next.find((s) => s.role === "primary");
    const second = next.findIndex((s) => s.role === "cascade");
    const s = next[second];
    if (first && s?.state === "planned" && !isOpen(first)) {
      if (first.state === "skipped" || reviewedThisHead(first)) s.state = "skipped";
      else toTrigger.push(second);
    }
  }

  if (strategy.type !== "skip") {
    const required = next.filter((s) => s.role === "primary" || s.role === "cascade");
    const lastLive = required.toReversed().find((s) => s.state !== "skipped");
    const fallbackIdx = next.findIndex((s) => s.role === "fallback");
    const fb = next[fallbackIdx];
    if (fb && fb.state === "planned") {
      const needFallback =
        strategy.type === "review"
          ? required.some(isDead) && !required.some(isOpen)
          : lastLive !== undefined && isDead(lastLive) && !required.some(isOpen);
      if (needFallback) toTrigger.push(fallbackIdx);
      else if (!required.some(isOpen) && !required.some(isDead)) fb.state = "skipped";
    }
  }

  // A cascade or fallback step whose reviewer is also sampled is never started itself: it
  // follows the sample step, so the reviewer runs once (and spends its quota once) per head.
  const started: number[] = [];
  let followed = false;
  for (const i of new Set(toTrigger)) {
    const s = next[i] as ReviewStep;
    const sample = next.find((x) => x.role === "sample" && x.reviewer === s.reviewer);
    if (!sample || (s.role !== "cascade" && s.role !== "fallback")) {
      started.push(i);
      continue;
    }
    // Still planned (about to be triggered this round): the next round copies its state.
    if (sample.state === "planned") continue;
    next[i] = followSample(s, sample);
    followed = true;
  }
  if (followed) {
    // A copied result can move the chain on (a completed result with a high finding
    // escalates to the next cascade reviewer; an unavailable one starts the fallback), and
    // the caller stops when nothing is left to trigger, so advance again now. Copied steps
    // are no longer planned, so this ends.
    const again = advance(next, strategy);
    return {
      steps: again.steps,
      toTrigger: [...new Set([...started, ...again.toTrigger])].toSorted((a, b) => a - b),
    };
  }
  return { steps: next, toTrigger: started.toSorted((a, b) => a - b) };
}

function followSample(s: ReviewStep, sample: ReviewStep): ReviewStep {
  const { reviewer, role } = s;
  const { role: _role, reviewer: _reviewer, viaSample: _via, ...result } = sample;
  return {
    ...result,
    reviewer,
    role,
    viaSample: true,
    note: [result.note, "same review as the sample step"].filter(Boolean).join("; "),
  };
}

/** Gate reason when `approval.human` includes `merge` and a maintainer requirement applies. */
export const AT_MERGE_REASON = "a maintainer decides at merge";
/** Ends the reason of a hold that a maintainer's approval of this commit cleared. */
export const CLEARED_BY_MAINTAINER = "cleared by maintainer approval";

/** The required reviewers whose review is missing because they are unavailable or failed. */
function deadReviewers(strategy: StrategyConfig, steps: ReviewStep[], level: Level): string[] {
  if (strategy.type === "skip") return [];
  const required = steps.filter((s) => s.role === "primary" || s.role === "cascade");
  if (required.some(isOpen)) return [];
  const live = required.filter((s) => s.state !== "skipped");
  // In a handoff either reviewer's review of this head is enough, also one that came late.
  const satisfied =
    (strategy.type === "handoff" && live.some(reviewedThisHead)) ||
    (strategy.type === "cascade" && heldAsPartial(strategy, steps, level));
  if (satisfied) return [];
  const last = strategy.type === "review" ? live : live.slice(-1);
  return last.filter(isDead).map((s) => s.reviewer);
}

interface MissingReview {
  reason: string;
  /** A maintainer's approval of this commit takes its place (ADR 0029). */
  clearable: boolean;
}

/** A required review that is missing, when nothing that counts at this level replaces it. */
function reviewHold(
  strategy: StrategyConfig,
  steps: ReviewStep[],
  level: Level,
): MissingReview | undefined {
  const dead = deadReviewers(strategy, steps, level);
  if (dead.length === 0) return undefined;
  const names = dead.join(", ");
  const fb = steps.find((s) => s.role === "fallback");
  // A cascade may have moved on because of a serious finding: its next review is then wanted
  // for what was found, not only because a reviewer is down.
  const clearable = strategy.type !== "cascade";
  if (!fb) {
    const reason =
      strategy.type === "handoff"
        ? `required reviewer unavailable (${names}) and nobody else reviewed this commit`
        : `required reviewer unavailable (${names}) and no fallback configured`;
    return { reason, clearable };
  }
  if (isOpen(fb)) return undefined;
  if (fb.state !== "completed") {
    return {
      reason: `required reviewer and fallback both unavailable (${names}, ${fb.reviewer})`,
      clearable,
    };
  }
  if (compareLevel(level, "L3") >= 0) {
    return {
      reason: `fallback ${fb.reviewer} reviewed instead of ${names}; at ${level} this does not satisfy the required review`,
      clearable: false,
    };
  }
  return undefined;
}

/**
 * The reason the gate waits for a maintainer because the reviewers were unavailable, so
 * nobody reviewed this commit; undefined when something else holds it. That is no fault of
 * the change, so an approval clears it. Built from reviewer names only.
 */
export function missingReview(
  strategy: StrategyConfig,
  steps: ReviewStep[],
  level: Level,
): string | undefined {
  const hold = reviewHold(strategy, steps, level);
  return hold?.clearable ? hold.reason : undefined;
}

/**
 * The reviews that only wait for the worker (`via: queue`), when nothing else is under way.
 * Nobody can say when they come, for example with the worker's machine off, so a maintainer's
 * approval of this commit may take their place (ADR 0032).
 */
export function queuedReviews(steps: ReviewStep[]): string[] {
  const open = steps.filter((s) => s.role !== "audit" && isOpen(s));
  const queued = open.filter((s) => s.state === "triggered" && s.jobId !== undefined);
  // A planned cascade or fallback step only starts depending on the others.
  const other = open.some((s) =>
    s.state === "triggered" ? s.jobId === undefined : s.role === "primary" || s.role === "sample",
  );
  return other ? [] : queued.map((s) => s.reviewer);
}

export interface GateInput {
  level: Level;
  strategy: StrategyConfig;
  steps: ReviewStep[];
  humanRequired: boolean;
  humanApproved: boolean;
  /**
   * Set when a review reported a finding that `block_on` treats as blocking (see
   * `blockingFinding`). The caller then requires maintainer approval for this head.
   */
  blockReason?: string;
  /**
   * `approval.human` includes `merge` and no other method has approved: the maintainer
   * requirement is met by whoever merges, so it never holds the gate (ADR 0016).
   */
  humanAtMerge?: boolean;
  /** Why human approval is missing; defaults to a generic message. */
  humanReason?: string;
  approvals?: HumanApproval[];
  mode: Policy["mode"];
}

/**
 * Merge gate (spec §7.1). A fallback satisfies the requirement only below L3; at L3+
 * it leaves the gate at action_required so a maintainer decides. The caller sets
 * `humanRequired` when `missingReview` has a reason.
 */
export function evaluateGate(input: GateInput): GateState {
  const { strategy, steps } = input;
  const reasons: string[] = [];
  let pending = false;
  let blocked = false;
  // Held only by what a maintainer's approval clears; `blocked` covers everything else.
  let awaitingApproval = false;

  const queued = input.humanAtMerge ? [] : queuedReviews(steps);
  if (queued.length > 0) {
    const reason = `${queued.join(", ")} waits for the worker`;
    if (input.humanApproved) reasons.push(`${reason}; ${CLEARED_BY_MAINTAINER}`);
    else {
      awaitingApproval = true;
      reasons.push(`${reason}; a maintainer may approve instead`);
    }
  } else if (strategy.type !== "skip") {
    const required = steps.filter((s) => s.role === "primary" || s.role === "cascade");
    const fb = steps.find((s) => s.role === "fallback");
    if (required.some(isOpen)) {
      pending = true;
      reasons.push("waiting for required reviewers");
    } else {
      const names = deadReviewers(strategy, steps, input.level).join(", ");
      const hold = reviewHold(strategy, steps, input.level);
      if (hold?.clearable && input.humanApproved) {
        reasons.push(`${hold.reason}; ${CLEARED_BY_MAINTAINER}`);
      } else if (hold) {
        // With `merge` nobody is waited for, so the hold stays, like a `block_on` one.
        if (hold.clearable && !input.humanAtMerge) awaitingApproval = true;
        else blocked = true;
        reasons.push(hold.reason);
      } else if (names && fb) {
        if (isOpen(fb)) {
          pending = true;
          reasons.push(`waiting for fallback reviewer ${fb.reviewer} (${names} unavailable)`);
        } else {
          reasons.push(`fallback ${fb.reviewer} reviewed instead of ${names}`);
        }
      }
    }
  }

  // A sampled second review is optional: the gate waits for it, but when it ends
  // unavailable or failed it is ignored (no fallback, no maintainer).
  for (const sample of steps.filter((s) => s.role === "sample" && isOpen(s))) {
    if (queued.length > 0) break;
    pending = true;
    reasons.push(`waiting for the sampled reviewer ${sample.reviewer}`);
  }

  if (!pending) {
    // The LLM reviewer's verdict (ADR 0016). Every completed step counts, so in a cascade a
    // first reviewer that asked for changes holds the gate even if the deeper one approved.
    // Audit steps only measure misses; a step without a verdict (CodeRabbit) never blocks here.
    const asked = steps.filter(
      (s) => s.role !== "audit" && s.state === "completed" && s.verdict === "request_changes",
    );
    if (asked.length > 0) {
      blocked = true;
      for (const s of asked) {
        reasons.push(
          `${s.reviewer} requested changes${s.verdictReason ? `: ${s.verdictReason}` : ""}`,
        );
      }
    }
  }

  const atMerge = Boolean(input.humanAtMerge) && !input.humanApproved;
  if (input.blockReason) {
    if (input.humanApproved) reasons.push(`${input.blockReason}; ${CLEARED_BY_MAINTAINER}`);
    else if (atMerge) {
      // With `merge` the hold stays (the human may still merge), but nobody is waited for.
      blocked = true;
      reasons.push(input.blockReason);
    } else {
      awaitingApproval = true;
      reasons.push(input.blockReason);
    }
  }

  if (input.humanRequired && !input.humanApproved) {
    if (atMerge) {
      reasons.push(AT_MERGE_REASON);
    } else {
      awaitingApproval = true;
      reasons.push(input.humanReason ?? "maintainer approval required");
    }
  }

  const enforced: Exclude<GateConclusion, "neutral"> = pending
    ? "pending"
    : blocked || awaitingApproval
      ? "action_required"
      : "success";
  const awaitingMaintainer = enforced === "action_required" && !blocked;
  if (enforced === "success" && reasons.length === 0) reasons.push("all requirements met");

  return {
    conclusion: input.mode === "shadow" ? "neutral" : enforced,
    enforcedConclusion: enforced,
    reasons,
    humanRequired: input.humanRequired,
    humanApproved: input.humanApproved,
    ...(input.approvals?.length ? { approvals: input.approvals } : {}),
    ...(atMerge ? { humanAtMerge: true } : {}),
    ...(awaitingMaintainer ? { awaitingMaintainer: true } : {}),
  };
}

/** Present in the gate reason that `blockingFinding` produces; `report` counts holds by it. */
export const BLOCK_ON_MARKER = "(block_on ";

/** What holds the gate under `block_on`: the reviewers, and what they did. */
export interface BlockingHold {
  reviewers: string[];
  /** The worst severity reported, or null when they requested changes. */
  severity: Severity | null;
}

/**
 * The holds findings put on the gate (`block_on`); empty when there are none. Only completed
 * primary, cascade, fallback and sample steps count, and audit steps never block; a step
 * that ended unavailable after it had verified findings, or while its change request on an
 * earlier commit is unanswered, counts for those. A step blocks
 * when it reported a severity at or above the threshold, or (with `change_requests`) when
 * its review requested changes. A reviewer that cannot report severity (for example
 * CodeRabbit, whose output is not parsed for severity) and did not request changes never
 * blocks, however many findings it has.
 */
export function blockingHolds(strategy: StrategyConfig, steps: ReviewStep[]): BlockingHold[] {
  if (strategy.type === "skip" || !strategy.block_on) return [];
  const min = strategy.block_on.min_severity;
  const counted = steps.filter(
    (s) =>
      s.role !== "audit" &&
      (s.state === "completed" ||
        (s.state === "unavailable" && (s.maxSeverity !== undefined || s.changesRequested))),
  );
  const holds: BlockingHold[] = [];

  const hits = counted.filter(
    (s) => s.maxSeverity !== undefined && severityAtLeast(s.maxSeverity, min),
  );
  if (hits.length > 0) {
    const worst = hits.reduce((a, b) =>
      severityAtLeast(b.maxSeverity as Severity, a.maxSeverity as Severity) ? b : a,
    ).maxSeverity as Severity;
    holds.push({ reviewers: hits.map((s) => s.reviewer), severity: worst });
  }

  if (strategy.block_on.change_requests) {
    const requested = counted.filter((s) => s.changesRequested);
    if (requested.length > 0) {
      holds.push({ reviewers: requested.map((s) => s.reviewer), severity: null });
    }
  }
  return holds;
}

/** The reason the gate is blocked by findings (see `blockingHolds`), or undefined. */
export function blockingFinding(
  strategy: StrategyConfig,
  steps: ReviewStep[],
  atMerge = false,
): string | undefined {
  if (strategy.type === "skip" || !strategy.block_on) return undefined;
  const min = strategy.block_on.min_severity;
  const who = atMerge ? AT_MERGE_REASON : "a maintainer must approve";
  const reasons = blockingHolds(strategy, steps).map(({ reviewers, severity }) => {
    const names = reviewers.join(", ");
    return severity
      ? `${names} reported a ${severity} finding ${BLOCK_ON_MARKER}${min}); ${who}`
      : `${names} requested changes ${BLOCK_ON_MARKER}change_requests); ${who}`;
  });
  return reasons.length > 0 ? reasons.join("; ") : undefined;
}

/** Present in the reason that `unreviewedHead` produces. */
export const UNREVIEWED_HEAD_MARKER = "(required review unavailable)";

/**
 * The reason the gate waits for a maintainer because nobody reviewed this head: a required
 * reviewer is unavailable, and what stands in for it is a result carried from an earlier
 * commit (ADR 0021). While the required reviewer works, a carried result is fine (ADR 0019).
 */
export function unreviewedHead(
  strategy: StrategyConfig,
  steps: ReviewStep[],
  atMerge = false,
): string | undefined {
  if (strategy.type === "skip") return undefined;
  const counted = steps.filter((s) => s.role !== "audit");
  const dead = counted.filter((s) => (s.role === "primary" || s.role === "cascade") && isDead(s));
  if (dead.length === 0 || counted.some(isOpen)) return undefined;
  const done = counted.filter((s) => s.state === "completed");
  const carried = done.filter((s) => s.reviewedHead !== undefined || s.approvalOnly);
  if (carried.length === 0 || carried.length < done.length) return undefined;
  const names = [...new Set(carried.map((s) => s.reviewer))].join(", ");
  const who = atMerge ? AT_MERGE_REASON : "a maintainer must approve";
  return `${names} did not review this commit ${UNREVIEWED_HEAD_MARKER}, ${dead.map((s) => s.reviewer).join(", ")} could not; ${who}`;
}

/**
 * A cascade that moved on only because a review was partial, to reviewers that could not
 * review: the partial review stands and `partlyReadHead` holds the gate, so a maintainer's
 * approval clears it. A dead reviewer after a serious finding still blocks.
 */
function heldAsPartial(
  strategy: Extract<StrategyConfig, { type: "cascade" }>,
  steps: ReviewStep[],
  level: Level,
): boolean {
  const partial = partialReviews(strategy, steps, level);
  return (
    partial.length > 0 &&
    !steps.some((s) => s.role === "fallback" && isOpen(s)) &&
    partial.every(({ unread: _unread, ...s }) => !escalates(s, strategy.escalate_on.min_severity))
  );
}

/** Present in the reason that `partlyReadHead` produces. */
export const PARTLY_READ_MARKER = "(diff not read in full)";

/** The required reviews of this head that cover only part of the diff, if nothing covers it all. */
export function partialReviews(
  strategy: StrategyConfig,
  steps: ReviewStep[],
  level: Level,
): ReviewStep[] {
  if (strategy.type === "skip") return [];
  const counted = steps.filter((s) => s.role !== "audit" && s.role !== "sample");
  if (counted.some((s) => s.state === "triggered")) return [];
  // From L3 up a cascade's fallback does not replace a required review, complete or not.
  const replaces = strategy.type !== "cascade" || compareLevel(level, "L3") < 0;
  const done = counted.filter((s) => reviewedThisHead(s) && (replaces || s.role !== "fallback"));
  // In a cascade and a handoff one complete review of the head is enough; reviewers of a
  // `review` strategy are all required.
  if (strategy.type !== "review" && done.some((s) => !s.unread)) return [];
  return done.filter((s) => s.unread);
}

/**
 * The reason the gate waits for a maintainer because a reviewer was not shown the whole diff
 * (ADR 0026). That is no fault of the change, so it is not a request for changes.
 */
export function partlyReadHead(
  strategy: StrategyConfig,
  steps: ReviewStep[],
  level: Level,
  atMerge = false,
): string | undefined {
  const partial = partialReviews(strategy, steps, level);
  if (partial.length === 0) return undefined;
  const names = [...new Set(partial.map((s) => s.reviewer))].join(", ");
  const files = Math.max(...partial.map((s) => s.unread?.files ?? 0));
  const who = atMerge ? AT_MERGE_REASON : "a maintainer must approve";
  // No paths here: they are the author's text, and this reason feeds the headline.
  return `${names} did not read everything ${PARTLY_READ_MARKER}${files > 0 ? `, ${files} file(s) left` : ""}; ${who}`;
}

function foundSomething(s: ReviewStep, min: Severity): boolean {
  if (s.state !== "completed") return false;
  if (s.maxSeverity) return severityAtLeast(s.maxSeverity, min);
  return Boolean(s.severityUnknown && (s.findingsCount ?? 0) > 0);
}

/**
 * Whether this decision should be flagged `review-miss:candidate` (spec §6.4):
 * - shadow: a reviewer that ran at the original level found something serious, so the
 *   downgrade would have skipped it;
 * - applied with audit: the audit reviewers found something serious;
 * - sampled: the sample reviewer found something serious and no other reviewer did.
 */
export function isMissCandidate(
  downgradeReason: string,
  audit: boolean,
  steps: ReviewStep[],
): boolean {
  // A carried review is of older code: comparing it with a review of this head misleads.
  steps = steps.filter((s) => !s.reviewedHead);
  if (downgradeReason === "shadow") {
    if (steps.some((s) => s.role !== "audit" && foundSomething(s, "high"))) return true;
  } else if (downgradeReason === "applied" && audit) {
    if (steps.some((s) => s.role === "audit" && foundSomething(s, "high"))) return true;
  }
  // The sampled second reviewer found something serious that no first reviewer did. A
  // cascade or fallback step that only follows the sample step is the same review.
  // Only judged once the first reviewers are done, and only when one of them completed.
  const first = steps.filter((s) => s.role !== "sample" && s.role !== "audit" && !s.viaSample);
  return (
    steps.some((s) => s.role === "sample" && foundSomething(s, "high")) &&
    !first.some(isOpen) &&
    first.some((s) => s.state === "completed") &&
    !first.some((s) => foundSomething(s, "high"))
  );
}
