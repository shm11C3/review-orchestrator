import { actedOn, labelOf, precision } from "./feedback.js";
import { LEVELS, type Level } from "./levels.js";
import { acceptanceRange, addReply, type ReplyTally, zeroReplyTally } from "./reply.js";
import { BLOCK_ON_MARKER } from "./strategy.js";
import {
  SEVERITIES,
  type ReviewStep,
  severityAtLeast,
  type Severity,
  type TokenUsage,
} from "./types.js";
import type { DecisionRecord } from "./report.js";
import { addUsage, zeroUsage } from "./usage.js";

/** A finding at or above this severity counts as "flagged" when comparing reviewers. */
export const FLAG_SEVERITY: Severity = "high";

/** Inline findings of one reviewer at one level, labelled by reactions. */
export interface FindingTally {
  posted: number;
  useful: number;
  wrong: number;
  unlabelled: number;
  actedOn: number;
}

const zeroTally = (): FindingTally => ({
  posted: 0,
  useful: 0,
  wrong: 0,
  unlabelled: 0,
  actedOn: 0,
});

export interface ReviewerQuality {
  name: string;
  /** Steps recorded for this reviewer, in any role and state. */
  runs: number;
  completed: number;
  unavailable: number;
  failed: number;
  skipped: number;
  /** Sum of findingsCount over completed steps. */
  findings: number;
  /** Completed steps with no findings. */
  clean: number;
  /** Completed steps by the worst severity they reported. */
  maxSeverity: Record<Severity, number>;
  /** Completed steps that found something but cannot report a severity. */
  severityUnknown: number;
  /** Decisions where block_on held the gate on a finding from this reviewer. */
  blockOnHolds: number;
  /** Pull requests merged while this reviewer's verdict was request_changes. */
  mergedWhileRequestedChanges: number;
  /** Pull requests merged after this reviewer's verdict was approve. */
  mergedAfterApproval: number;
  /** review-miss:candidate decisions, by the review level the reviewer ran at. */
  candidatesByLevel: Record<Level, number>;
  /** Inline findings by the level the reviewer ran at; empty without recorded feedback. */
  feedbackByLevel: Record<Level, FindingTally>;
  /** Replies to the same findings; acceptance, kept apart from the reaction labels. */
  repliesByLevel: Record<Level, ReplyTally>;
  /** Token usage summed over the steps that recorded it; `runs` counts those steps. */
  usage: TokenUsage & { runs: number };
  /** The same by the level the step ran at (audit steps: the rule level). */
  usageByLevel: Record<Level, TokenUsage & { runs: number }>;
}

export type Agreement = "both_flagged" | "both_clean" | "disagree" | "other";

export interface PairAgreement {
  a: string;
  b: string;
  /** Pull request heads where both reviewers completed. */
  compared: number;
  counts: Record<Agreement, number>;
}

export interface QualityReport {
  reviewers: ReviewerQuality[];
  /** Triage token usage over the decisions that recorded it; `runs` counts those decisions. */
  triageUsage: TokenUsage & { runs: number };
  pairs: PairAgreement[];
}

type Verdict = "flagged" | "clean" | "minor";

const zeroSeverities = (): Record<Severity, number> =>
  Object.fromEntries(SEVERITIES.map((s) => [s, 0])) as Record<Severity, number>;
const zeroTallies = (): Record<Level, FindingTally> =>
  Object.fromEntries(LEVELS.map((l) => [l, zeroTally()])) as Record<Level, FindingTally>;
const zeroReplies = (): Record<Level, ReplyTally> =>
  Object.fromEntries(LEVELS.map((l) => [l, zeroReplyTally()])) as Record<Level, ReplyTally>;
const zeroRunUsage = (): TokenUsage & { runs: number } => ({ ...zeroUsage(), runs: 0 });
const zeroUsageLevels = (): Record<Level, TokenUsage & { runs: number }> =>
  Object.fromEntries(LEVELS.map((l) => [l, zeroRunUsage()])) as Record<
    Level,
    TokenUsage & { runs: number }
  >;
const addRun = (
  a: TokenUsage & { runs: number },
  u: TokenUsage,
): TokenUsage & { runs: number } => ({
  ...addUsage(a, u),
  runs: a.runs + 1,
});
const zeroLevels = (): Record<Level, number> =>
  Object.fromEntries(LEVELS.map((l) => [l, 0])) as Record<Level, number>;

/**
 * A reviewer that cannot report severity is "flagged" by any finding, since there is no
 * way to tell a serious one from a minor one; the report says so next to the pair table.
 */
function verdict(s: ReviewStep): Verdict {
  if (s.maxSeverity) return severityAtLeast(s.maxSeverity, FLAG_SEVERITY) ? "flagged" : "minor";
  if ((s.findingsCount ?? 0) > 0) return s.severityUnknown ? "flagged" : "minor";
  return "clean";
}

/** Reviewers named in a block_on reason produced by `blockingFinding`. */
export function blockOnReviewers(reasons: string[]): string[] {
  const out: string[] = [];
  for (const r of reasons) {
    const i = r.indexOf(` reported a `);
    if (!r.includes(BLOCK_ON_MARKER) || i < 0) continue;
    out.push(...r.slice(0, i).split(", "));
  }
  return out;
}

const WORSE: Record<Verdict, number> = { clean: 0, minor: 1, flagged: 2 };

export function buildQuality(records: DecisionRecord[]): QualityReport {
  const byName = new Map<string, ReviewerQuality>();
  const ensure = (name: string) => {
    let q = byName.get(name);
    if (!q) {
      q = {
        name,
        runs: 0,
        completed: 0,
        unavailable: 0,
        failed: 0,
        skipped: 0,
        findings: 0,
        clean: 0,
        maxSeverity: zeroSeverities(),
        severityUnknown: 0,
        blockOnHolds: 0,
        mergedWhileRequestedChanges: 0,
        mergedAfterApproval: 0,
        candidatesByLevel: zeroLevels(),
        feedbackByLevel: zeroTallies(),
        repliesByLevel: zeroReplies(),
        usage: zeroRunUsage(),
        usageByLevel: zeroUsageLevels(),
      };
      byName.set(name, q);
    }
    return q;
  };

  let triageUsage = zeroRunUsage();
  for (const { decision: d, labels, feedback } of records) {
    if (d.triage.usage) triageUsage = addRun(triageUsage, d.triage.usage);
    const candidate = d.missCandidate || labels.includes("review-miss:candidate");
    // Reviewer -> level it reviewed at: audit steps run the pre-downgrade (rule-level) strategy.
    const ran = new Map<string, Level>();
    for (const s of d.steps) {
      // A cascade or fallback step that followed a sample step is the same review: count it once.
      if (s.viaSample) continue;
      const q = ensure(s.reviewer);
      q.runs++;
      if (s.state === "unavailable") q.unavailable++;
      else if (s.state === "failed") q.failed++;
      else if (s.state === "skipped") q.skipped++;
      const level = s.role === "audit" ? d.rule.level : d.strategyLevel;
      // A failed call can still have cost tokens, so usage is counted whatever the state.
      if (s.usage) {
        q.usage = addRun(q.usage, s.usage);
        q.usageByLevel[level] = addRun(q.usageByLevel[level], s.usage);
      }
      if (s.state !== "completed") continue;
      q.completed++;
      if (!ran.has(s.reviewer) || s.role === "audit") ran.set(s.reviewer, level);
      q.findings += s.findingsCount ?? 0;
      if (s.maxSeverity) q.maxSeverity[s.maxSeverity]++;
      else if ((s.findingsCount ?? 0) > 0 && s.severityUnknown) q.severityUnknown++;
      if ((s.findingsCount ?? 0) === 0 && !s.maxSeverity) q.clean++;
    }
    for (const f of feedback ?? []) {
      const q = ensure(f.reviewer);
      const level = f.level ?? ran.get(f.reviewer) ?? d.strategyLevel;
      const t = q.feedbackByLevel[level];
      t.posted++;
      t[labelOf(f)]++;
      if (actedOn(f)) t.actedOn++;
      if (f.reply) addReply(q.repliesByLevel[level], f.reply);
    }
    if (candidate) for (const [name, level] of ran) ensure(name).candidatesByLevel[level]++;
    for (const name of new Set(blockOnReviewers(d.gate.reasons))) ensure(name).blockOnHolds++;
    for (const [name, v] of Object.entries(d.merge?.verdicts ?? {})) {
      if (v === "request_changes") ensure(name).mergedWhileRequestedChanges++;
      else if (v === "approve") ensure(name).mergedAfterApproval++;
    }
  }

  // Agreement: one decision per PR head (the latest), a reviewer's worst completed step.
  const latest = new Map<string, DecisionRecord>();
  for (const r of records) {
    const key = `${r.decision.repo}#${r.decision.pr}@${r.decision.headSha}`;
    const prev = latest.get(key);
    if (!prev || r.decision.updatedAt >= prev.decision.updatedAt) latest.set(key, r);
  }
  const pairs = new Map<string, PairAgreement>();
  for (const { decision: d } of latest.values()) {
    const verdicts = new Map<string, Verdict>();
    for (const s of d.steps) {
      // Pairs compare reviews of the same head, which a carried review is not.
      if (s.state !== "completed" || s.reviewedHead) continue;
      const v = verdict(s);
      const prev = verdicts.get(s.reviewer);
      if (!prev || WORSE[v] > WORSE[prev]) verdicts.set(s.reviewer, v);
    }
    const names = [...verdicts.keys()].toSorted();
    for (let i = 0; i < names.length; i++) {
      for (let j = i + 1; j < names.length; j++) {
        const a = names[i] as string;
        const b = names[j] as string;
        const va = verdicts.get(a) as Verdict;
        const vb = verdicts.get(b) as Verdict;
        const kind: Agreement =
          va === "flagged" && vb === "flagged"
            ? "both_flagged"
            : va === "clean" && vb === "clean"
              ? "both_clean"
              : (va === "flagged") !== (vb === "flagged")
                ? "disagree"
                : "other";
        const key = `${a}\u0000${b}`;
        let p = pairs.get(key);
        if (!p) {
          p = {
            a,
            b,
            compared: 0,
            counts: { both_flagged: 0, both_clean: 0, disagree: 0, other: 0 },
          };
          pairs.set(key, p);
        }
        p.compared++;
        p.counts[kind]++;
      }
    }
  }

  return {
    triageUsage,
    reviewers: [...byName.values()].toSorted((x, y) => x.name.localeCompare(y.name)),
    pairs: [...pairs.values()],
  };
}

export function renderQuality(q: QualityReport): string[] {
  // Triage can spend tokens even when no decision ran a reviewer (L0, skip strategies).
  if (q.reviewers.length === 0) return renderUsage(q);
  const out: string[] = [];
  out.push("Reviewer quality (per reviewer, over all recorded steps):");
  for (const r of q.reviewers) {
    out.push(
      `  ${r.name}: runs ${r.runs}, completed ${r.completed}, unavailable ${r.unavailable}, failed ${r.failed}, skipped ${r.skipped}`,
    );
    const sev = SEVERITIES.toReversed()
      .map((s) => `${s} ${r.maxSeverity[s]}`)
      .join(", ");
    out.push(
      `    findings ${r.findings}; max severity per run: clean ${r.clean}, ${sev}, severity unknown ${r.severityUnknown}`,
    );
    const cands = LEVELS.map((l) => `${l} ${r.candidatesByLevel[l]}`).join(", ");
    out.push(`    block_on holds ${r.blockOnHolds}; review-miss:candidate by level: ${cands}`);
    if (r.mergedAfterApproval > 0 || r.mergedWhileRequestedChanges > 0) {
      out.push(
        `    merged after approve ${r.mergedAfterApproval}, merged while it requested changes ${r.mergedWhileRequestedChanges}`,
      );
    }
  }
  out.push("");
  out.push(...renderPrecision(q));
  out.push(...renderAcceptance(q));
  out.push(
    `Reviewer agreement (same PR and head, both completed; flagged = a ${FLAG_SEVERITY}+ finding, or any finding from a reviewer that cannot report severity):`,
  );
  if (q.pairs.length === 0) out.push("  no PR head has two completed reviewers");
  for (const p of q.pairs) {
    out.push(
      `  ${p.a} / ${p.b}: ${p.compared} compared, both flagged ${p.counts.both_flagged}, both clean ${p.counts.both_clean}, disagree ${p.counts.disagree}, other ${p.counts.other}`,
    );
  }
  out.push("");
  out.push(...renderUsage(q));
  out.push(
    "Cost is not estimated: token usage is shown without prices (they change). Agreement is not accuracy; without a human verdict (review-miss labels) neither reviewer is ground truth.",
  );
  return out;
}

/** Per reviewer and level: findings posted, labels from reactions, acted on, precision. */
export function renderPrecision(q: QualityReport): string[] {
  const out: string[] = [];
  for (const r of q.reviewers) {
    const rows = LEVELS.filter((l) => r.feedbackByLevel[l].posted > 0);
    if (rows.length === 0) continue;
    if (out.length === 0) out.push("Reviewer precision (inline findings, labelled by reactions):");
    for (const l of rows) {
      const t = r.feedbackByLevel[l];
      const p = precision(t.useful, t.wrong);
      out.push(
        `  ${r.name} ${l}: posted ${t.posted}, useful ${t.useful}, wrong ${t.wrong}, unlabelled ${t.unlabelled}, acted on ${t.actedOn}, precision ${p === null ? "–" : `${p}%`}`,
      );
    }
  }
  if (out.length > 0) {
    out.push(
      "  Convention: 👍 on a finding = useful, 👎 = wrong or noise (the PR author's or a collaborator's; bots ignored; equal votes count as unlabelled). Precision = useful / (useful + wrong). Acted on = thread resolved or the commented line changed in a later commit. Only inline comments are read; findings in a review body cannot be labelled.",
      "",
    );
  }
  return out;
}

/** Per reviewer and level: what the replies say became of the findings. */
export function renderAcceptance(q: QualityReport): string[] {
  const out: string[] = [];
  for (const r of q.reviewers) {
    for (const l of LEVELS) {
      const t = r.repliesByLevel[l];
      if (t.read === 0) continue;
      const range = acceptanceRange(t);
      const rate = !range
        ? "–"
        : range.low === range.high
          ? `${range.low}%`
          : `${range.low}–${range.high}%`;
      out.push(
        `  ${r.name} ${l}: replied ${t.accepted + t.declined + t.unclear} of ${t.read}, accepted ${t.accepted} (commit confirmed ${t.commitConfirmed}), declined ${t.declined}, unclear ${t.unclear}, acceptance ${rate}`,
      );
    }
  }
  if (out.length === 0) return [];
  return [
    "Finding acceptance (inline findings, from the replies to them):",
    ...out,
    "  Acceptance is not precision: a reply says what was done about a finding, not whether it was right, and AI agents write many of them. Replies of the PR author and collaborators are matched against fixed phrases (bots ignored); a range counts the unclear ones as declined, then as accepted. Commit confirmed = the reply names a commit of the pull request that changed the file after the finding.",
    "",
  ];
}

const fmt = (n: number) => String(Math.round(n));

function usageLine(label: string, u: TokenUsage & { runs: number }): string {
  const avg = (n: number) => fmt(n / u.runs);
  return `  ${label}: ${u.runs} run(s), ${u.calls} call(s); total input ${u.inputTokens}, cache read ${u.cacheReadTokens}, cache write ${u.cacheWriteTokens}, output ${u.outputTokens}; per run input ${avg(u.inputTokens)}, cache read ${avg(u.cacheReadTokens)}, cache write ${avg(u.cacheWriteTokens)}, output ${avg(u.outputTokens)}`;
}

/** Token totals and per-run averages for triage and per reviewer and level. */
export function renderUsage(q: QualityReport): string[] {
  const out: string[] = [];
  if (q.triageUsage.runs > 0) out.push(usageLine("triage", q.triageUsage));
  for (const r of q.reviewers) {
    if (r.usage.runs === 0) continue;
    out.push(usageLine(r.name, r.usage));
    for (const l of LEVELS) {
      const u = r.usageByLevel[l];
      if (u.runs > 0) out.push(usageLine(`  ${r.name} ${l}`, u));
    }
  }
  if (out.length === 0) return [];
  return [
    "Token usage (steps that recorded it; input = uncached input tokens, cache read/write reported by the provider):",
    ...out,
    "",
  ];
}
