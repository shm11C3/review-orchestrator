import { compareLevel } from "../core/levels.js";
import type { Decision } from "../core/types.js";
import type { GitHubPort, RepoRef } from "../github/port.js";

/** Marks the one comment per pull request that explains a raised level. */
export const LEVEL_RAISED_MARKER = "<!-- review-orchestrator:level-raised -->";

const MAX_REASONS = 6;
const MAX_REASON_CHARS = 400;

/**
 * Model output must not notify people, render links or images, or break the comment's
 * markup: every Markdown metacharacter is backslash-escaped so the text renders literally,
 * HTML is escaped, and mentions get a zero-width space.
 */
const neutralize = (s: string): string =>
  s
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_REASON_CHARS)
    .replace(/[\\`*_{}[\]()#+\-.!|~>]/g, (c) => `\\${c}`)
    .replace(/</g, "&lt;")
    .replace(/@/g, "@\u200b");

/** Whether triage raised the level above the path rules, for this decision. */
export function triageRaised(d: Decision): boolean {
  return d.triage.ok && compareLevel(d.triage.proposedLevel, d.rule.level) > 0;
}

/**
 * The comment explaining why triage raised the level, or a short note that the
 * current head is no longer raised. Pure.
 */
export function renderLevelRaised(d: Decision): string {
  const sha = d.headSha.slice(0, 7);
  if (!triageRaised(d)) {
    const final = d.resolution.finalLevel;
    const how =
      final === d.rule.level
        ? "the path rules' level"
        : `the path rules gave ${d.rule.level}, and the policy's downgrade rules set it to ${final}`;
    return `${LEVEL_RAISED_MARKER}\nReview level for \`${sha}\`: **${final}** (${how}); triage no longer raises it.`;
  }
  const rules =
    d.rule.matched.length > 0 ? d.rule.matched.map((r) => `\`${r}\``).join(", ") : "none";
  const reasons = d.triage.reasons
    .slice(0, MAX_REASONS)
    .map((r) => `- ${neutralize(r)}`)
    .filter((l) => l.length > 2);
  return [
    LEVEL_RAISED_MARKER,
    `#### Review level raised to ${d.triage.proposedLevel} (from ${d.rule.level}) for \`${sha}\``,
    "",
    `The path rules gave **${d.rule.level}** (matched: ${rules}). Triage judged that the change needs more review and raised it to **${d.triage.proposedLevel}**, which decides the reviewers and the gate for this commit.`,
    "",
    ...(reasons.length > 0
      ? ["Why (triage model output):", ...reasons]
      : ["Triage gave no reasons."]),
  ].join("\n");
}

/**
 * Keeps one comment on the pull request that says why the level was raised: created
 * when triage first raises it, updated when the reasons or the head change, and turned into
 * a short "no longer raised" note when a later head is not raised. Best effort.
 */
export async function syncLevelRaisedComment(
  gh: GitHubPort,
  repo: RepoRef,
  number: number,
  d: Decision,
  botLogin: string | undefined,
  log: (m: string) => void = () => {},
): Promise<void> {
  try {
    const existing = (await gh.listIssueComments(repo, number)).find(
      (c) => c.body.startsWith(LEVEL_RAISED_MARKER) && (!botLogin || c.userLogin === botLogin),
    );
    if (!existing && !triageRaised(d)) return;
    const body = renderLevelRaised(d);
    if (!existing) {
      await gh.createIssueComment(repo, number, body);
    } else if (existing.body !== body && existing.id !== undefined) {
      await gh.updateIssueComment(repo, existing.id, body);
    }
  } catch (e) {
    log(`could not update the level-raised comment: ${(e as Error).message}`);
  }
}
