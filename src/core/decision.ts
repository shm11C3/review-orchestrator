import { TRIAGE_MAINTAINER_NOTE } from "./maintainer.js";
import type { Decision, TokenUsage } from "./types.js";

const MARKER = "review-orchestrator:decision";
const PATTERN = new RegExp(`<!-- ${MARKER}:([A-Za-z0-9+/=]+) -->`);

/**
 * The decision log is embedded in the check run summary (spec §11). It is base64
 * encoded so that text from the PR or the LLM can never close the HTML comment.
 */
export function embedDecision(decision: Decision): string {
  const b64 = Buffer.from(JSON.stringify(decision), "utf8").toString("base64");
  return `<!-- ${MARKER}:${b64} -->`;
}

export function extractDecision(summary: string | null | undefined): Decision | null {
  if (!summary) return null;
  const m = PATTERN.exec(summary);
  if (!m?.[1]) return null;
  try {
    const parsed = JSON.parse(Buffer.from(m[1], "base64").toString("utf8")) as Decision;
    return parsed.schema === 1 ? parsed : null;
  } catch {
    return null;
  }
}

const shortHash = (h: string) => h.replace(/^sha256:/, "").slice(0, 12);

const esc = (s: string) => s.replace(/[<>|]/g, (c) => `&#${c.charCodeAt(0)};`).replace(/\n/g, " ");

export function checkTitle(d: Decision): string {
  const g = d.gate;
  const shadow = d.mode === "shadow" ? " [shadow]" : "";
  return `${d.resolution.finalLevel}: ${g.headline ?? g.enforcedConclusion}${shadow}`;
}

/** Human-readable check run summary, followed by the embedded decision. */
export function renderSummary(d: Decision): string {
  const r = d.resolution;
  const dg = r.downgrade;
  const lines: string[] = [];
  lines.push(`### Review level ${r.finalLevel}${d.mode === "shadow" ? " (shadow mode)" : ""}`);
  lines.push("");
  if (d.levelMeaning) {
    lines.push(`> ${esc(d.levelMeaning)}`);
    lines.push("");
  }
  if (d.policySource === "builtin") {
    lines.push(
      "> No `.review-policy.yaml` on the base branch, so the built-in policy was used: review level labels only, nothing is gated. Run `review-orchestrator init` to create one.",
    );
    lines.push("");
  }
  if (d.carriedFrom) {
    lines.push(
      `> The change is unchanged since \`${d.carriedFrom.slice(0, 7)}\` (for example after a rebase), so its completed reviews carry over and were not run again.`,
      "",
    );
  }
  lines.push("| | |");
  lines.push("|---|---|");
  lines.push(`| Base commit | \`${d.baseSha.slice(0, 7)}\` |`);
  lines.push(`| Policy | \`${shortHash(d.policyHash)}\` (read from the base commit) |`);
  lines.push(`| Rule level | ${d.rule.level} (floor ${d.rule.floor}) |`);
  lines.push(`| Matched rules | ${d.rule.matched.join(", ") || "none"} |`);
  lines.push(
    `| Triage | ${
      d.triage.ok
        ? `${d.triage.proposedLevel}${d.triage.requiresMaintainer ? " (asks for a maintainer)" : ""}`
        : `unavailable (${esc(d.triage.error ?? "not configured")})`
    } |`,
  );
  const first = d.triage.decisionModel;
  if (first) {
    const answer =
      first.level === undefined
        ? `failed (${esc(first.error ?? "unknown error")})`
        : `${first.level} (probability ${(first.probability ?? 0).toFixed(2)}${
            first.maintainerProbability === undefined
              ? ""
              : `, maintainer needed ${first.maintainerProbability.toFixed(2)}`
          })`;
    const use = first.used
      ? "used, the LLM was not asked"
      : first.stage === "shadow"
        ? "recorded only"
        : first.level === undefined
          ? "the LLM decided"
          : `not sure enough (needs ${first.minConfidence}), the LLM decided`;
    lines.push(`| Triage decision model | ${esc(first.model)}: ${answer}; ${use} |`);
  }
  const verified = Object.entries(d.checkers)
    .filter(([, v]) => v)
    .map(([k]) => k);
  lines.push(`| Checkers passed | ${verified.join(", ") || "none"} |`);
  lines.push(
    `| Downgrade | ${dg.reason}${dg.className ? ` (class ${dg.className}, stage ${dg.effectiveStage}${dg.effectiveStage !== dg.stage ? `, configured ${dg.stage}` : ""})` : ""}${dg.targetLevel && dg.reason === "shadow" ? ` would be ${dg.targetLevel}` : ""} |`,
  );
  lines.push(`| Audit | ${r.audit ? "yes" : "no"} |`);
  if (d.humanWaiver) {
    const w = d.humanWaiver;
    lines.push(
      `| Maintainer waiver | ${w.reason} (${w.rules.join(", ")}, stage ${w.stage}${w.reason === "shadow" ? ", would lift the requirement" : ""}) |`,
    );
  }
  if (d.size) {
    lines.push(
      `| Change size | ${d.size.lines} lines in ${d.size.files} files${d.size.above ? `; above the limit: ${d.size.above}` : ""} |`,
    );
  }
  lines.push(
    `| Maintainer approval | ${d.gate.humanRequired ? (d.gate.humanApproved ? "approved" : d.gate.humanAtMerge ? "decided at merge" : "required") : "not required"} |`,
  );
  lines.push("");
  if (d.steps.length) {
    lines.push("| Reviewer | Role | State | Findings | Verdict |");
    lines.push("|---|---|---|---|---|");
    for (const s of d.steps) {
      const f =
        s.findingsCount === undefined
          ? "-"
          : `${s.findingsCount}${s.maxSeverity ? ` (max ${s.maxSeverity})` : ""}`;
      const carried = s.reviewedHead
        ? `review of \`${s.reviewedHead.slice(0, 7)}\`, not requested again`
        : "";
      const note = [carried, s.note].filter(Boolean).join("; ");
      lines.push(
        `| ${s.reviewer} | ${s.role} | ${s.state}${note ? ` – ${esc(note)}` : ""} | ${f} | ${s.verdict ? `${s.verdict}${s.verdictReason ? ` – ${esc(s.verdictReason)}` : ""}` : "-"} |`,
      );
    }
    lines.push("");
  }
  if (d.sampled) {
    const names = d.sampled.reviewers.map(esc).join(", ");
    lines.push(
      `Sampled for a second review by ${names} (${Math.round(d.sampled.rate * 1000) / 10}% of ${d.strategyLevel} pull requests).`,
      "",
    );
  }
  if (d.triage.ok && d.triage.requiresMaintainer) {
    lines.push(`${TRIAGE_MAINTAINER_NOTE} The reasons below are the model's.`, "");
  }
  if (d.triage.ok && d.triage.reasons.length) {
    lines.push("<details><summary>Triage reasons (model output)</summary>");
    lines.push("");
    for (const reason of d.triage.reasons) lines.push(`- ${esc(reason)}`);
    lines.push("");
    lines.push("</details>");
    lines.push("");
  }
  const usageRows: string[] = [];
  const usageRow = (who: string, u: TokenUsage) =>
    usageRows.push(
      `| ${esc(who)} | ${u.calls} | ${u.inputTokens} | ${u.cacheReadTokens} | ${u.cacheWriteTokens} | ${u.outputTokens} |`,
    );
  if (first?.usage) usageRow(`triage decision model (${first.model})`, first.usage);
  if (d.triage.usage) usageRow("triage", d.triage.usage);
  for (const s of d.steps) if (s.usage) usageRow(`${s.reviewer} (${s.role})`, s.usage);
  if (usageRows.length > 0) {
    lines.push(
      "<details><summary>Token usage</summary>",
      "",
      "| Who | Calls | Input | Cache read | Cache write | Output |",
      "|---|---|---|---|---|---|",
      ...usageRows,
      "",
      "</details>",
      "",
    );
  }
  if (d.policyDrift) {
    const p = d.policyDrift;
    lines.push(
      `> This PR was judged by the policy at its base commit (\`${d.baseSha.slice(0, 7)}\`, \`${shortHash(d.policyHash)}\`). \`${esc(p.branch)}\` now has a different policy (\`${p.sha.slice(0, 7)}\`, \`${shortHash(p.hash)}\`); update or rebase this branch to apply it.`,
      "",
    );
  }
  lines.push(`**Gate:** ${d.gate.enforcedConclusion} – ${d.gate.reasons.map(esc).join("; ")}`);
  if (d.missCandidate) lines.push("", "⚠️ Flagged `review-miss:candidate` for maintainer review.");
  if (d.merge) {
    const verdicts = Object.entries(d.merge.verdicts)
      .map(([name, v]) => `${esc(name)}: ${v}`)
      .join(", ");
    lines.push(
      "",
      `**Merged** by @${esc(d.merge.by)} at ${esc(d.merge.at)} with the gate ${d.merge.gateConclusion}${verdicts ? ` (${verdicts})` : ""}.`,
    );
  }
  lines.push("", embedDecision(d));
  return lines.join("\n");
}
