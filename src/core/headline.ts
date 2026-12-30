import type { MaintainerSources } from "./maintainer.js";
import {
  BLOCK_ON_MARKER,
  CLEARED_BY_MAINTAINER,
  PARTLY_READ_MARKER,
  UNREVIEWED_HEAD_MARKER,
} from "./strategy.js";
import type { GateState, ReviewStep } from "./types.js";

export interface HeadlineInput {
  gate: GateState;
  steps: ReviewStep[];
  draft: boolean;
  sources: MaintainerSources;
  /** `blockingFinding`'s reason when findings hold the gate (`block_on`). */
  blockReason?: string;
  /** The human adapter's reason when approval is missing. */
  humanReason?: string;
}

/** Roles the gate waits for (audit steps only measure misses). */
const WAITED_FOR = new Set(["primary", "cascade", "fallback", "sample"]);

const unique = (xs: string[]): string[] => [...new Set(xs)];

const isOpen = (s: ReviewStep): boolean => s.state === "planned" || s.state === "triggered";

/** `evaluateGate`'s reasons that hold because a required review is missing. */
const isReviewerBlocker = (r: string): boolean =>
  !r.endsWith(CLEARED_BY_MAINTAINER) &&
  (r.startsWith("required reviewer") || r.includes("does not satisfy the required review"));

/**
 * What asks for a maintainer, as short phrases: the findings that hold the gate, then the
 * rules, the strategy, triage and the size. Built from reviewer names, rule names and levels only.
 */
function maintainerWhy(i: HeadlineInput): string[] {
  const parts: string[] = [];
  for (const segment of i.blockReason?.split("; ") ?? []) {
    for (const marker of [BLOCK_ON_MARKER, UNREVIEWED_HEAD_MARKER, PARTLY_READ_MARKER]) {
      const at = segment.indexOf(` ${marker}`);
      if (at > 0) parts.push(segment.slice(0, at));
    }
  }
  if (i.sources.rules.length > 0) {
    parts.push(`${i.sources.rules.length === 1 ? "rule" : "rules"} ${i.sources.rules.join(", ")}`);
  }
  if (i.sources.strategy) parts.push(`${i.sources.strategy} strategy`);
  if (i.sources.triage) parts.push("triage");
  if (i.sources.levelNotJudged) parts.push("review level not judged");
  if (i.sources.withheld) parts.push("not reviewed by a model");
  if (i.sources.size) parts.push(`large change: ${i.sources.size}`);
  return parts;
}

function needsMaintainer(i: HeadlineInput): string {
  const why = maintainerWhy(i);
  const reason = i.humanReason ?? "";
  const head = reason.includes("no maintainers are configured")
    ? "Needs maintainer approval, but no maintainers are configured"
    : reason.includes("approval.self is never")
      ? "Needs another maintainer's approval"
      : "Needs maintainer approval";
  return why.length > 0 ? `${head} (${why.join("; ")})` : head;
}

const waitsForMaintainer = (g: GateState): boolean =>
  g.humanRequired && !g.humanApproved && !g.humanAtMerge;

/** The gate as it would be enforced, in one short line. */
function enforcedHeadline(i: HeadlineInput): string {
  const g = i.gate;
  switch (g.enforcedConclusion) {
    case "pending": {
      if (i.draft) return "Draft: reviewers start when it is ready for review";
      const open = i.steps.filter((s) => WAITED_FOR.has(s.role) && isOpen(s));
      // A planned cascade or fallback step only runs if an earlier step escalates or is
      // unavailable, so it is not named while something else is under way. When nothing
      // is (a deferred step), the first open step in chain order is what the gate waits on.
      const active = open.filter(
        (s) => s.state === "triggered" || s.role === "primary" || s.role === "sample",
      );
      const first = open.find((s) => s.role !== "fallback") ?? open[0];
      const named = unique(
        (active.length > 0 ? active : first ? [first] : []).map((s) => s.reviewer),
      );
      const waiting =
        named.length > 0 ? `Waiting for ${named.join(", ")}` : "Waiting for reviewers";
      if (!waitsForMaintainer(g)) return waiting;
      const why = maintainerWhy(i);
      return `${waiting}, then maintainer approval${why.length > 0 ? ` (${why.join("; ")})` : ""}`;
    }
    case "action_required": {
      // Everything that holds the gate is named, the reviewers first: a request for changes
      // still holds it after a maintainer approves. The verdict reason is model output, so
      // only the reviewer's name is shown.
      const asked = unique(
        i.steps
          .filter((s) => s.role !== "audit" && s.state === "completed")
          .filter((s) => s.verdict === "request_changes")
          .map((s) => s.reviewer),
      );
      const parts: string[] = [];
      if (asked.length > 0) parts.push(`${asked.join(", ")} requested changes`);
      // The strategy's own blocking reasons (an unavailable required reviewer, a fallback
      // that does not count at L3+), built from reviewer names and levels.
      parts.push(...g.reasons.filter(isReviewerBlocker));
      if (waitsForMaintainer(g)) parts.push(needsMaintainer(i));
      if (parts.length === 0) return g.reasons[0] ?? "Action required";
      return (
        parts
          // Reviewer names keep their case; only our own "Needs …" is lowered mid-line.
          .map((p, k) => (k === 0 ? p : `${p.charAt(0).toLowerCase()}${p.slice(1)}`))
          .join("; ")
      );
    }
    case "success": {
      const by = unique((g.approvals ?? []).map((a) => a.by));
      if (by.length > 0) return `Passed, approved by ${by.join(", ")}`;
      if (g.humanAtMerge) return "Passed; a maintainer decides at merge";
      return "Passed";
    }
  }
}

/**
 * One line saying why the gate is where it is, for the check run's title and the commit
 * status: who it waits for, or what a maintainer must clear. Never model output.
 */
export function gateHeadline(i: HeadlineInput): string {
  const line = enforcedHeadline(i);
  return i.gate.conclusion === "neutral" ? `Not enforced (shadow mode): ${line}` : line;
}
