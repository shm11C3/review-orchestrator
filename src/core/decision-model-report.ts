import { compareLevel } from "./levels.js";
import type { DecisionRecord } from "./report.js";

export const DECISION_MODEL_THRESHOLDS = [0.5, 0.6, 0.7, 0.8, 0.9, 0.95, 0.99] as const;

/** What `trusted` would have done at one `min_confidence`, on heads where both answered. */
export interface ThresholdRow {
  threshold: number;
  /** Heads the decision model would have decided without the LLM. */
  decided: number;
  same: number;
  /** Decided a higher level than the LLM: a stronger review than needed. */
  higher: number;
  /** Decided a lower level than the LLM: the direction that loses review. */
  lower: number;
  /**
   * Decided without a maintainer although the LLM asked for one, whatever the level (only
   * with `triage.require_human`). Counted beside the level columns, not instead of them.
   */
  maintainerLost: number;
}

export interface DecisionModelReport {
  model: string;
  answers: number;
  failures: number;
  /** Heads the decision model decided alone; the LLM gave nothing to compare with. */
  used: number;
  /** Heads where both the decision model and the LLM answered. */
  compared: number;
  rows: ThresholdRow[];
}

/** Compare the decision model with the LLM, per decision model, once per pull request head. */
export function buildDecisionModelReport(records: DecisionRecord[]): DecisionModelReport[] {
  const latest = new Map<string, DecisionRecord["decision"]>();
  for (const { decision: d } of records) {
    // A carried decision repeats the answers of an earlier head.
    if (!d.triage.decisionModel || d.carriedFrom) continue;
    const key = `${d.repo}#${d.pr}@${d.headSha}`;
    const prev = latest.get(key);
    if (!prev || d.updatedAt >= prev.updatedAt) latest.set(key, d);
  }
  const byModel = new Map<string, DecisionModelReport>();
  for (const { triage } of latest.values()) {
    const a = triage.decisionModel;
    if (!a) continue;
    let r = byModel.get(a.model);
    if (!r) {
      r = {
        model: a.model,
        answers: 0,
        failures: 0,
        used: 0,
        compared: 0,
        rows: DECISION_MODEL_THRESHOLDS.map((threshold) => ({
          threshold,
          decided: 0,
          same: 0,
          higher: 0,
          lower: 0,
          maintainerLost: 0,
        })),
      };
      byModel.set(a.model, r);
    }
    if (a.level === undefined || a.probability === undefined) {
      r.failures++;
      continue;
    }
    r.answers++;
    if (a.used) {
      r.used++;
      continue;
    }
    if (!triage.ok) continue;
    r.compared++;
    // The same confidence the gate uses: the least sure of the questions asked.
    const m = a.maintainerProbability;
    const confidence = Math.min(a.probability, m === undefined ? 1 : Math.max(m, 1 - m));
    const diff = compareLevel(a.level, triage.proposedLevel);
    for (const row of r.rows) {
      if (confidence < row.threshold) continue;
      row.decided++;
      if (diff === 0) row.same++;
      else if (diff > 0) row.higher++;
      else row.lower++;
      if (triage.requiresMaintainer && !(m !== undefined && m > 0.5)) row.maintainerLost++;
    }
  }
  return [...byModel.values()];
}

export function renderDecisionModelReport(reports: DecisionModelReport[]): string[] {
  const out: string[] = [];
  for (const r of reports) {
    out.push(
      `Triage decision model ${r.model}: ${r.answers} answers, ${r.failures} failures, ${r.used} used without the LLM, ${r.compared} compared with the LLM`,
    );
    if (r.compared === 0) continue;
    out.push(
      "  min_confidence  decided  same  higher  lower (than the LLM)  maintainer request lost",
    );
    for (const row of r.rows) {
      const share = Math.round((100 * row.decided) / r.compared);
      out.push(
        `  ${row.threshold.toFixed(2).padEnd(14)}  ${`${share}%`.padStart(7)}  ${String(row.same).padStart(4)}  ${String(row.higher).padStart(6)}  ${String(row.lower).padStart(5)}  ${String(row.maintainerLost).padStart(38)}`,
      );
    }
    if (r.used > 0) {
      out.push(
        "  Heads decided without the LLM are not compared, so with stage trusted these rows cover only the unsure ones.",
      );
    }
  }
  return out;
}
