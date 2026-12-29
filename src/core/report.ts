import type { Policy } from "../policy/schema.js";
import {
  buildDecisionModelReport,
  type DecisionModelReport,
  renderDecisionModelReport,
} from "./decision-model-report.js";
import type { FindingFeedback } from "./feedback.js";
import { LEVELS, type Level } from "./levels.js";
import { buildQuality, type QualityReport, renderQuality } from "./reviewer-quality.js";
import type { Decision, Stage } from "./types.js";

/** One line of a collect/replay JSONL file. */
export interface DecisionRecord {
  decision: Decision;
  labels: string[];
  merged?: boolean;
  /** Inline findings of the self reviewers with their labels; absent in older files. */
  feedback?: FindingFeedback[];
  source: "check_run" | "replay";
}

export interface ClassReport {
  name: string;
  configuredStage: Stage | null;
  requiresChecker: boolean;
  matched: number;
  shadow: number;
  applied: number;
  audits: number;
  candidates: number;
  unresolvedCandidates: number;
  confirmedMisses: number;
  rejected: number;
  recommendation: string;
}

export interface Report {
  total: number;
  byRuleLevel: Record<Level, number>;
  byFinalLevel: Record<Level, number>;
  triageFailures: number;
  downgradeReasons: Record<string, number>;
  /** Per reviewer: how many decisions run it as primary, and as possible cascade. */
  reviewerLoad: Record<string, { primary: number; cascade: number; audit: number }>;
  classes: ClassReport[];
  quality: QualityReport;
  decisionModels: DecisionModelReport[];
}

/** Initial promotion thresholds (spec §6.4); doubled for classes with no checker. */
export const PROMOTION = {
  shadowToSampled: { decisions: 30 },
  sampledToTrusted: { applied: 50, audits: 10 },
};

const zeroLevels = (): Record<Level, number> =>
  Object.fromEntries(LEVELS.map((l) => [l, 0])) as Record<Level, number>;

function recommend(c: Omit<ClassReport, "recommendation">): string {
  const k = c.requiresChecker ? 1 : 2;
  if (c.confirmedMisses > 0)
    return "demote: confirmed miss in the data (automatic demotion applies)";
  if (c.unresolvedCandidates > 0) {
    return `keep: ${c.unresolvedCandidates} review-miss:candidate label(s) need a maintainer verdict`;
  }
  switch (c.configuredStage) {
    case "shadow": {
      const need = PROMOTION.shadowToSampled.decisions * k;
      return c.shadow >= need
        ? `promote to sampled (${c.shadow} shadow decisions, no misses)`
        : `keep: ${c.shadow}/${need} shadow decisions`;
    }
    case "sampled": {
      const needApplied = PROMOTION.sampledToTrusted.applied * k;
      const needAudits = PROMOTION.sampledToTrusted.audits * k;
      return c.applied >= needApplied && c.audits >= needAudits
        ? `promote to trusted (${c.applied} applied, ${c.audits} audits, no misses)`
        : `keep: ${c.applied}/${needApplied} applied, ${c.audits}/${needAudits} audits`;
    }
    case "trusted":
      return "keep: already trusted";
    case "off":
      return "keep: class is off";
    default:
      return "class not in the current policy";
  }
}

export function buildReport(records: DecisionRecord[], policy?: Policy): Report {
  const report: Report = {
    total: records.length,
    byRuleLevel: zeroLevels(),
    byFinalLevel: zeroLevels(),
    triageFailures: 0,
    downgradeReasons: {},
    reviewerLoad: {},
    classes: [],
    quality: buildQuality(records),
    decisionModels: buildDecisionModelReport(records),
  };
  const classes = new Map<string, Omit<ClassReport, "recommendation">>();
  const ensure = (name: string) => {
    let c = classes.get(name);
    if (!c) {
      const cfg = policy?.downgrade?.classes.find((x) => x.name === name);
      c = {
        name,
        configuredStage: cfg?.stage ?? null,
        requiresChecker: (cfg?.requires.length ?? 1) > 0,
        matched: 0,
        shadow: 0,
        applied: 0,
        audits: 0,
        candidates: 0,
        unresolvedCandidates: 0,
        confirmedMisses: 0,
        rejected: 0,
      };
      classes.set(name, c);
    }
    return c;
  };
  for (const cfg of policy?.downgrade?.classes ?? []) ensure(cfg.name);

  for (const { decision: d, labels } of records) {
    report.byRuleLevel[d.rule.level]++;
    report.byFinalLevel[d.resolution.finalLevel]++;
    if (!d.triage.ok) report.triageFailures++;
    const reason = d.resolution.downgrade.reason;
    report.downgradeReasons[reason] = (report.downgradeReasons[reason] ?? 0) + 1;

    for (const s of d.steps) {
      const load = report.reviewerLoad[s.reviewer] ?? { primary: 0, cascade: 0, audit: 0 };
      report.reviewerLoad[s.reviewer] = load;
      if (s.role === "primary") load.primary++;
      else if (s.role === "cascade") load.cascade++;
      else if (s.role === "audit") load.audit++;
    }

    const name = d.resolution.downgrade.className;
    if (!name) continue;
    const c = ensure(name);
    c.matched++;
    if (reason === "shadow") c.shadow++;
    if (reason === "applied") c.applied++;
    if (d.resolution.audit) c.audits++;
    const candidate = d.missCandidate || labels.includes("review-miss:candidate");
    const confirmed = labels.includes("review-miss");
    const rejected = labels.includes("review-miss:rejected");
    if (candidate || confirmed) c.candidates++;
    if (confirmed) c.confirmedMisses++;
    if (rejected) c.rejected++;
    if (candidate && !confirmed && !rejected) c.unresolvedCandidates++;
  }

  report.classes = [...classes.values()].map((c) => ({ ...c, recommendation: recommend(c) }));
  return report;
}

export function renderReport(r: Report, reviewersOfInterest: string[] = []): string {
  const out: string[] = [];
  out.push(`Decisions: ${r.total} (triage unavailable: ${r.triageFailures})`);
  out.push("");
  out.push("Level   rule  final");
  for (const l of LEVELS) {
    out.push(
      `${l}      ${String(r.byRuleLevel[l]).padStart(4)}  ${String(r.byFinalLevel[l]).padStart(5)}`,
    );
  }
  out.push("");
  out.push("Downgrade outcomes:");
  for (const [k, v] of Object.entries(r.downgradeReasons).toSorted((a, b) => b[1] - a[1])) {
    out.push(`  ${k.padEnd(20)} ${v}`);
  }
  out.push("");
  out.push("Reviewer load (decisions that run it as primary / possible cascade / audit):");
  for (const [name, load] of Object.entries(r.reviewerLoad)) {
    const pct = r.total ? Math.round((100 * (load.primary + load.cascade)) / r.total) : 0;
    const flag = reviewersOfInterest.includes(name)
      ? `  -> at most ${pct}% of PRs, vs 100% if every PR went to ${name}`
      : "";
    out.push(`  ${name.padEnd(14)} ${load.primary} / ${load.cascade} / ${load.audit}${flag}`);
  }
  out.push("");
  const quality = renderQuality(r.quality);
  if (quality.length > 0) out.push(...quality, "");
  const decisionModels = renderDecisionModelReport(r.decisionModels);
  if (decisionModels.length > 0) out.push(...decisionModels, "");
  out.push("Downgrade classes:");
  for (const c of r.classes) {
    out.push(
      `  ${c.name} [${c.configuredStage ?? "?"}] matched ${c.matched}, shadow ${c.shadow}, applied ${c.applied}, audits ${c.audits}, candidates ${c.candidates} (unresolved ${c.unresolvedCandidates}), confirmed misses ${c.confirmedMisses}`,
    );
    out.push(`    ${c.recommendation}`);
  }
  return out.join("\n");
}
