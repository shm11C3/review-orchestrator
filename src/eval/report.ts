import type { EvalRecord } from "./run.js";

const pct = (n: number, of: number) => (of === 0 ? "-" : `${Math.round((100 * n) / of)}%`);
const avg = (n: number, of: number) => (of === 0 ? "-" : (n / of).toFixed(1));

const caught = (rs: EvalRecord[], cause?: string) => {
  const e = rs.flatMap((r) => r.expected).filter((x) => cause === undefined || x.cause === cause);
  const hit = e.filter((x) => x.finding !== null).length;
  return `${pct(hit, e.length)} (${hit}/${e.length})`;
};
// A finding that matches no known problem may still be right: these need reading.
const other = (r: EvalRecord) =>
  r.findings.length -
  new Set(r.expected.flatMap((e) => (e.finding === null ? [] : [e.finding]))).size;
const sum = (ns: number[]) => ns.reduce((a, b) => a + b, 0);
const clean = (rs: EvalRecord[]) => rs.filter((r) => r.expected.length === 0);
const known = (rs: EvalRecord[]) => rs.filter((r) => r.expected.length > 0);

/**
 * One column per reviewer. Rates are over the runs that finished; a failed run is counted on
 * its own line and nowhere else.
 */
export function renderEvaluation(records: readonly EvalRecord[]): string {
  const names = [...new Set(records.map((r) => r.reviewer))];
  const causes = [...new Set(records.flatMap((r) => r.expected.map((e) => e.cause)))].toSorted();
  const done = (name: string) => records.filter((r) => r.reviewer === name && !r.error);
  const row = (label: string, cell: (rs: EvalRecord[], name: string) => string) =>
    `| ${label} | ${names.map((n) => cell(done(n), n)).join(" | ")} |`;
  return [
    `| | ${names.join(" | ")} |`,
    `|---|${names.map(() => "---|").join("")}`,
    row("Runs finished", (rs) => String(rs.length)),
    row("Runs failed", (_, n) =>
      String(records.filter((r) => r.reviewer === n && r.error !== undefined).length),
    ),
    row("**Known problems reported**", (rs) => caught(rs)),
    ...causes.map((c) => row(`– ${c}`, (rs) => caught(rs, c))),
    row("Other findings per run, cases with known problems", (rs) =>
      avg(sum(known(rs).map(other)), known(rs).length),
    ),
    row("Findings per run, cases without", (rs) =>
      avg(sum(clean(rs).map(other)), clean(rs).length),
    ),
    row("Request changes, cases without", (rs) => {
      const decided = clean(rs).filter((r) => r.verdict !== undefined);
      return pct(decided.filter((r) => r.verdict === "request_changes").length, decided.length);
    }),
    row("No verdict (code could not be read)", (rs) =>
      String(rs.filter((r) => r.verdict === undefined).length),
    ),
    // Such a review waits for a maintainer whatever its verdict (ADR 0026).
    row("Diff not read in full", (rs) =>
      String(rs.filter((r) => r.notes.some((n) => /not read in full/.test(n))).length),
    ),
    row("Seconds per run", (rs) => avg(sum(rs.map((r) => r.seconds ?? 0)), rs.length)),
    row("Output tokens per run", (rs) =>
      avg(sum(rs.map((r) => r.usage?.outputTokens ?? 0)), rs.length),
    ),
    row("Input tokens per run (cached included)", (rs) =>
      avg(
        sum(
          rs.map((r) =>
            r.usage ? r.usage.inputTokens + r.usage.cacheReadTokens + r.usage.cacheWriteTokens : 0,
          ),
        ),
        rs.length,
      ),
    ),
  ].join("\n");
}
