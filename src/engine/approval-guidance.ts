import {
  authorIsOnlyMaintainer,
  commentApprovalOffered,
  maintainersOf,
  NO_COMMENT_APPROVAL_RULES,
} from "../adapters/human.js";
import { maintainerSources, withheldReason } from "../core/maintainer.js";
import { code } from "../core/markdown.js";
import {
  blockingFinding,
  blockingHolds,
  missingReview,
  queuedReviews,
  partialReviews,
  strategyFor,
  unreviewedHead,
} from "../core/strategy.js";
import type { Decision, ReviewStep } from "../core/types.js";
import type { GitHubPort, RepoRef } from "../github/port.js";
import type { Policy } from "../policy/schema.js";

/** Marks the one comment per pull request that says how to approve. */
export const APPROVAL_GUIDANCE_MARKER = "<!-- review-orchestrator:approval-needed -->";

/** Names the head commit a waiting comment was posted for. */
export function approvalHeadMarker(headSha: string): string {
  return `<!-- review-orchestrator:approval-head:${headSha} -->`;
}

/** Whether the gate is waiting for a maintainer to approve this head commit. */
export function waitsForMaintainer(d: Decision): boolean {
  const g = d.gate;
  return d.mode === "enforce" && g.humanRequired && !g.humanApproved && !g.humanAtMerge;
}

/** Logins must not notify anyone from this comment. */
const mention = (login: string): string => `@​${login}`;

/** What a reviewer left unread, so the maintainer knows where to look. */
function unreadList({ unread }: ReviewStep): string {
  if (!unread) return "";
  const names = unread.names.map(code).join(", ");
  const more = unread.files - unread.names.length;
  return [
    unread.files > 0
      ? `${unread.files} file(s) not read in full (${names}${more > 0 ? `, and ${more} more` : ""})`
      : "",
    unread.listTruncated ? "GitHub did not list every changed file" : "",
  ]
    .filter(Boolean)
    .join(", ");
}

/** Why a maintainer is needed, from the decision and the policy only (no model text). */
function whyNeeded(d: Decision, policy: Policy): string {
  const src = maintainerSources(policy, d);
  const parts = blockingHolds(strategyFor(policy, d.strategyLevel), d.steps).map((h) => {
    const names = [...new Set(h.reviewers)].map(code).join(", ");
    return h.severity
      ? `${names} reported a finding of ${h.severity} severity`
      : `${names} requested changes`;
  });
  if (src.rules.length > 0) {
    const one = src.rules.length === 1;
    parts.push(
      `${one ? "rule" : "rules"} ${src.rules.map(code).join(", ")} require${one ? "s" : ""} a maintainer`,
    );
  }
  if (src.strategy) parts.push(`the ${src.strategy} strategy requires a maintainer`);
  if (src.triage) parts.push("triage asked for a maintainer");
  if (src.levelNotJudged) {
    parts.push(
      `triage failed, so nobody checked whether this change needs more than ${d.strategyLevel}, which has no reviewer`,
    );
  }
  if (src.withheld) parts.push(withheldReason(src.withheld));
  if (src.size) parts.push(`the change is large: ${src.size}`);
  const strategy = strategyFor(policy, d.strategyLevel);
  const queued = queuedReviews(d.steps);
  if (queued.length > 0) {
    parts.push(
      `${queued.map(code).join(", ")} waits for the worker, which is off or busy; the review comes when it is back, and an approval lets the change through without it`,
    );
  }
  const missing = missingReview(strategy, d.steps, d.strategyLevel);
  if (missing) parts.push(missing);
  else if (unreviewedHead(strategy, d.steps)) {
    parts.push("a required reviewer was unavailable and no other review covers this commit");
  }
  for (const s of partialReviews(strategy, d.steps, d.strategyLevel)) {
    parts.push(`${code(s.reviewer)} could not read the whole diff: ${unreadList(s)}`);
  }
  if (parts.length === 0) parts.push("a review finding holds the gate until a maintainer approves");
  return `${parts.join("; ")}.`;
}

/**
 * How to clear a CodeRabbit change request that holds the gate, or null when none does.
 * The command is written with an HTML entity for the `@`: CodeRabbit reads comments and
 * could act on ours, so the raw body must never contain its mention. It still renders and
 * copies as the command.
 */
function codeRabbitHint(d: Decision, policy: Policy): string | null {
  const strategy = strategyFor(policy, d.strategyLevel);
  if (strategy.type === "skip" || !strategy.block_on?.change_requests) return null;
  const isCodeRabbit = (name: string) => policy.reviewers[name]?.adapter === "coderabbit";
  const holds = d.steps.some(
    (s) =>
      s.role !== "audit" &&
      (s.state === "completed" || s.state === "unavailable") &&
      s.changesRequested &&
      isCodeRabbit(s.reviewer),
  );
  if (!holds) return null;
  // Nobody's command would count (see CodeRabbitReviewer.maintainerApproval).
  if (maintainersOf(policy).length === 0) return null;
  if (policy.approval.self === "never" && authorIsOnlyMaintainer(policy, d.author.login)) {
    return null;
  }
  const hint =
    "Once CodeRabbit's findings are fixed or answered, a maintainer can comment <code>&#64;coderabbitai approve</code>, which clears its change request for this and later commits.";
  const src = maintainerSources(policy, d);
  const others = d.steps.map((s) =>
    isCodeRabbit(s.reviewer) ? { ...s, changesRequested: false } : s,
  );
  const more =
    src.rules.length > 0 ||
    src.strategy !== undefined ||
    src.triage ||
    src.levelNotJudged === true ||
    src.size !== undefined ||
    src.withheld !== undefined ||
    blockingFinding(strategy, others) !== undefined ||
    missingReview(strategy, d.steps, d.strategyLevel) !== undefined ||
    unreviewedHead(strategy, d.steps) !== undefined ||
    partialReviews(strategy, d.steps, d.strategyLevel).length > 0;
  return more ? `${hint} The approval above is still needed for the rest.` : hint;
}

export interface GuidanceOptions {
  /** Running as the GitHub App: the Approve button exists on the `review-gate` check. */
  buttonsAvailable: boolean;
}

/**
 * The comment saying how to approve while the gate waits for a maintainer, or a short note
 * once it no longer does. Pure.
 */
export function renderApprovalGuidance(d: Decision, policy: Policy, opts: GuidanceOptions): string {
  const sha = d.headSha.slice(0, 7);
  if (!waitsForMaintainer(d)) {
    const by = [...new Set((d.gate.approvals ?? []).map((a) => mention(a.by)))];
    const note =
      d.gate.humanApproved && by.length > 0
        ? `Approved by ${by.join(", ")} for ${code(sha)}.`
        : `No maintainer approval needed for ${code(sha)}.`;
    return `${APPROVAL_GUIDANCE_MARKER}\n${note}`;
  }

  const methods = new Set(policy.approval.human);
  const sole = authorIsOnlyMaintainer(policy, d.author.login);
  const matchedExcluded = d.rule.matched.some((r) => NO_COMMENT_APPROVAL_RULES.has(r));
  const commentOk = commentApprovalOffered(policy, d.rule.matched, d.author.login);
  const selfNever = policy.approval.self === "never";
  const authorMaintainer = maintainersOf(policy).includes(d.author.login.toLowerCase());
  const button = methods.has("button") && opts.buttonsAvailable && !(sole && selfNever);
  const reviewOk = methods.has("review") && !sole;

  const how: string[] = [];
  if (reviewOk) how.push("- Approve the pull request (a review).");
  if (button) how.push("- Use the **Approve** button on the `review-gate` check.");
  const blocks: string[] = [];
  if (commentOk) {
    blocks.push(
      "- Comment (a maintainer with write access must post it):",
      "",
      "  ```",
      `  /review-orchestrator approve ${sha}`,
      "  ```",
    );
  }

  const lines = [
    APPROVAL_GUIDANCE_MARKER,
    `#### Maintainer approval needed for ${code(sha)}`,
    "",
    `Why: ${whyNeeded(d, policy)}`,
    "",
  ];
  if (how.length + blocks.length > 0) {
    lines.push("How to approve:", ...how, ...blocks);
    lines.push("", `An approval counts for this commit only; a new commit needs a new approval.`);
  } else if (sole && selfNever) {
    lines.push(
      `The author's own approval does not count under this policy (${code("approval.self: never")}); another maintainer must approve, or a repository admin can merge by bypassing the rule.`,
    );
  } else {
    lines.push(
      "No approval method works for the author here; a repository admin can merge by bypassing the rule.",
    );
  }
  if (sole && !selfNever && methods.has("review")) {
    lines.push(
      "",
      `GitHub does not let the author (${mention(d.author.login)}) approve their own pull request, so a review does not count here.`,
    );
  }
  if (selfNever && authorMaintainer && !sole) {
    lines.push("", "The author's own approval does not count under this policy.");
  }
  if (methods.has("comment") && matchedExcluded && !(sole && commentOk)) {
    // Name only the methods that work here: a sole-maintainer author cannot review.
    const instead = [reviewOk ? "a review" : "", button ? "the Approve button" : ""].filter(
      Boolean,
    );
    lines.push(
      "",
      commentOk
        ? "On changes to the review policy or its instruction files only the author's comment counts; other maintainers approve by review."
        : `Comments do not count for changes to the review policy or its instruction files${instead.length > 0 ? `; approve with ${instead.join(" or ")}` : ""}.`,
    );
  }
  const hint = codeRabbitHint(d, policy);
  if (hint) lines.push("", hint);
  lines.push("", approvalHeadMarker(d.headSha));
  return lines.join("\n");
}

/**
 * Keeps one comment on the pull request that says how to approve. It is posted when the gate
 * starts waiting for a maintainer, and posted again, at the end of the conversation, when it
 * waits for a new head: an edit of a comment far up the thread is easy to miss and notifies
 * nobody. The earlier one is then deleted. For the same head it is updated (only when the
 * body differs), and turned into a short note once nothing is waited for. Best effort.
 */
export async function syncApprovalGuidanceComment(
  gh: GitHubPort,
  repo: RepoRef,
  number: number,
  d: Decision,
  policy: Policy,
  botLogin: string | undefined,
  buttonsAvailable: boolean,
  log: (m: string) => void = () => {},
): Promise<void> {
  try {
    const mine = (await gh.listIssueComments(repo, number)).filter(
      (c) => c.body.startsWith(APPROVAL_GUIDANCE_MARKER) && (!botLogin || c.userLogin === botLogin),
    );
    const existing = mine.at(-1);
    const waits = waitsForMaintainer(d);
    if (!existing && !waits) return;
    const body = renderApprovalGuidance(d, policy, { buttonsAvailable });
    if (!existing || (waits && !existing.body.includes(approvalHeadMarker(d.headSha)))) {
      // Post first, then delete: a failure in between leaves an extra comment, never none.
      await gh.createIssueComment(repo, number, body);
      for (const c of mine) {
        if (c.id !== undefined) await gh.deleteIssueComment(repo, c.id);
      }
    } else if (existing.body !== body && existing.id !== undefined) {
      await gh.updateIssueComment(repo, existing.id, body);
    }
  } catch (e) {
    log(`could not update the approval guidance comment: ${(e as Error).message}`);
  }
}
