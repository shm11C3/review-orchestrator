import type { MaintainerSources } from "./maintainer.js";
import { BLOCK_ON_MARKER } from "./strategy.js";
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

/**
 * What asks for a maintainer, as short phrases: the findings that hold the gate, then the
 * rules, the strategy and triage. Built from reviewer names, rule names and levels only.
 */
function maintainerWhy(i: HeadlineInput): string[] {
  const parts: string[] = [];
  for (const segment of i.blockReason?.split("; ") ?? []) {
    const at = segment.indexOf(` ${BLOCK_ON_MARKER}`);
    if (at > 0) parts.push(segment.slice(0, at));
  }
  if (i.sources.rules.length > 0) {
    parts.push(`${i.sources.rules.length === 1 ? "rule" : "rules"} ${i.sources.rules.join(", ")}`);
  }
  if (i.sources.strategy) parts.push(`${i.sources.strategy} strategy`);
  if (i.sources.triage) parts.push("triage");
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
      const open = unique(
        i.steps
          .filter((s) => WAITED_FOR.has(s.role))
          .filter((s) => s.state === "planned" || s.state === "triggered")
          .map((s) => s.reviewer),
      );
      const waiting = open.length > 0 ? `Waiting for ${open.join(", ")}` : "Waiting for reviewers";
      if (!waitsForMaintainer(g)) return waiting;
      const why = maintainerWhy(i);
      return `${waiting}, then maintainer approval${why.length > 0 ? ` (${why.join("; ")})` : ""}`;
    }
    case "action_required": {
      // A reviewer's request for changes holds the gate even after a maintainer approves, so
      // it comes first. The verdict reason is model output: name the reviewers only.
      const asked = unique(
        i.steps
          .filter((s) => s.role !== "audit" && s.state === "completed")
          .filter((s) => s.verdict === "request_changes")
          .map((s) => s.reviewer),
      );
      if (asked.length > 0) {
        const line = `${asked.join(", ")} requested changes`;
        if (!waitsForMaintainer(g)) return line;
        const more = needsMaintainer(i);
        return `${line}; ${more.charAt(0).toLowerCase()}${more.slice(1)}`;
      }
      if (waitsForMaintainer(g)) return needsMaintainer(i);
      // The remaining reasons (an unavailable reviewer) are built from policy names.
      return g.reasons[0] ?? "Action required";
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
