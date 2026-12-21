import type { HumanApproval, PullRequestContext } from "../core/types.js";
import type { GitHubPort, RepoRef } from "../github/port.js";
import type { Policy } from "../policy/schema.js";

export function maintainersOf(policy: Policy): string[] {
  return Object.values(policy.reviewers)
    .flatMap((r) => (r.adapter === "human" ? r.maintainers : []))
    .map((m) => m.replace(/^@/, "").toLowerCase());
}

/** A click on the review-gate check's Approve button, as received by the GitHub App. */
export interface ButtonClick {
  by: string;
  headSha: string;
  at: string;
}

/**
 * Rules whose changes must be approved by review or button, never by comment (§17.4). The bot
 * does not approve them either (ADR 0016), unless `approval.bot_approves_policy_changes` is set
 * and a maintainer has approved the head (ADR 0018).
 */
export const NO_COMMENT_APPROVAL_RULES = new Set([
  "policy-self",
  "triage-instructions",
  "reviewer-instructions",
]);

const excludedFromComments = (matchedRules: readonly string[]): boolean =>
  matchedRules.some((r) => NO_COMMENT_APPROVAL_RULES.has(r));

/**
 * Whether the author's own approval by comment counts for a pull request that matched these
 * rules (`approval.self`). The single source of truth for the check, the guidance comment
 * and the gate reason.
 */
export function selfApprovalAllowed(policy: Policy, matchedRules: readonly string[]): boolean {
  const mode = policy.approval.self;
  if (mode === "never") return false;
  if (mode === "always") return true;
  return !excludedFromComments(matchedRules);
}

/** Whether the author's own approval by review or button may count at all. */
export function selfApprovalEnabled(policy: Policy): boolean {
  return policy.approval.self !== "never";
}

/**
 * Whether `login`'s approval comment counts for a pull request by `authorLogin` that matched
 * these rules. Others' comments never count on policy and instruction changes; the author's
 * follow `approval.self`.
 */
export function commentApprovalAllowedFor(
  policy: Policy,
  matchedRules: readonly string[],
  login: string,
  authorLogin: string,
): boolean {
  if (!policy.approval.human.includes("comment")) return false;
  if (login.toLowerCase() === authorLogin.toLowerCase()) {
    return selfApprovalAllowed(policy, matchedRules);
  }
  return !excludedFromComments(matchedRules);
}

/** Whether some maintainer's comment would count here, so the command is worth showing. */
export function commentApprovalOffered(
  policy: Policy,
  matchedRules: readonly string[],
  authorLogin: string,
): boolean {
  return maintainersOf(policy).some((m) =>
    commentApprovalAllowedFor(policy, matchedRules, m, authorLogin),
  );
}

/**
 * The author is a maintainer and the only one, so GitHub's rule against approving your own
 * pull request leaves them without a review approval.
 */
export function authorIsOnlyMaintainer(policy: Policy, authorLogin: string): boolean {
  const maintainers = maintainersOf(policy);
  const author = authorLogin.toLowerCase();
  return maintainers.includes(author) && maintainers.every((m) => m === author);
}

const COMMENT_PATTERN = /^\/review-orchestrator approve ([0-9a-f]{7,40})\s*$/im;

const WRITE_ROLES = new Set(["admin", "maintain", "write"]);

export interface HumanApprovalResult {
  approved: boolean;
  approvals: HumanApproval[];
  /** Why approval is still missing, and how to give it. */
  reason?: string;
}

export interface HumanApprovalInput {
  gh: GitHubPort;
  repo: RepoRef;
  ctx: PullRequestContext;
  policy: Policy;
  matchedRules: string[];
  /** Approvals recorded earlier for this decision (kept in the check run). */
  recorded: HumanApproval[];
  /** Button clicks received since the last run. */
  clicks: ButtonClick[];
  /** True when the Approve button is actually available (running as the GitHub App). */
  buttonsAvailable: boolean;
}

export async function hasWriteAccess(
  gh: GitHubPort,
  repo: RepoRef,
  login: string,
): Promise<boolean> {
  try {
    return WRITE_ROLES.has(await gh.getPermission(repo, login));
  } catch {
    return false;
  }
}

/**
 * Collect the approvals that count for the current head commit (spec §17.3). Every
 * method requires a configured maintainer, and every approval is bound to the head SHA.
 */
export async function evaluateHumanApproval(i: HumanApprovalInput): Promise<HumanApprovalResult> {
  const { gh, repo, ctx, policy } = i;
  const maintainers = maintainersOf(policy);
  const methods = new Set(policy.approval.human);
  const buttons = methods.has("button") && i.buttonsAvailable;
  const isMaintainer = (login: string) => maintainers.includes(login.toLowerCase());
  const author = ctx.author.login.toLowerCase();
  // The author's own approval follows approval.self, whatever method it came by.
  const selfOk = (login: string) => login.toLowerCase() !== author || selfApprovalEnabled(policy);
  const counts = (a: HumanApproval): boolean =>
    a.headSha === ctx.headSha &&
    isMaintainer(a.by) &&
    selfOk(a.by) &&
    (a.method !== "button" || buttons) &&
    (a.method !== "comment" ||
      commentApprovalAllowedFor(policy, i.matchedRules, a.by, ctx.author.login));
  const approvals: HumanApproval[] = i.recorded.filter(counts);

  if (methods.has("review")) {
    const reviews = await gh.listReviews(repo, ctx.number);
    const latest = new Map<string, (typeof reviews)[number]>();
    for (const r of reviews) {
      const login = r.userLogin.toLowerCase();
      if (!isMaintainer(login) || !selfOk(login)) continue;
      if (!["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(r.state)) continue;
      const prev = latest.get(login);
      if (!prev || (r.submittedAt ?? "") >= (prev.submittedAt ?? "")) latest.set(login, r);
    }
    for (const [login, r] of latest) {
      if (r.state === "APPROVED" && r.commitId === ctx.headSha) {
        approvals.push({
          by: login,
          method: "review",
          at: r.submittedAt ?? "",
          headSha: ctx.headSha,
        });
      }
    }
  }

  if (buttons) {
    for (const click of i.clicks) {
      if (click.headSha !== ctx.headSha || !isMaintainer(click.by) || !selfOk(click.by)) continue;
      if (!(await hasWriteAccess(gh, repo, click.by))) continue;
      approvals.push({
        by: click.by.toLowerCase(),
        method: "button",
        at: click.at,
        headSha: ctx.headSha,
      });
    }
  }

  if (methods.has("comment")) {
    for (const c of await gh.listIssueComments(repo, ctx.number)) {
      if (!isMaintainer(c.userLogin)) continue;
      if (!commentApprovalAllowedFor(policy, i.matchedRules, c.userLogin, ctx.author.login)) {
        continue;
      }
      const sha = COMMENT_PATTERN.exec(c.body)?.[1];
      if (!sha || !ctx.headSha.startsWith(sha.toLowerCase())) continue;
      if (!(await hasWriteAccess(gh, repo, c.userLogin))) continue;
      approvals.push({
        by: c.userLogin.toLowerCase(),
        method: "comment",
        at: c.createdAt,
        headSha: ctx.headSha,
      });
    }
  }

  const unique = [...new Map(approvals.map((a) => [`${a.by}:${a.method}`, a] as const)).values()];
  if (unique.length > 0) return { approved: true, approvals: unique };

  const authorIsMaintainer = isMaintainer(ctx.author.login);
  const others = maintainers.filter((m) => m !== author);
  let reason = "maintainer approval required";
  if (maintainers.length === 0) {
    reason = "maintainer approval required, but no maintainers are configured";
  } else if (authorIsMaintainer && others.length === 0) {
    const limit =
      "maintainer approval required: the author is the only maintainer and GitHub does not allow approving your own pull request";
    const commentAllowed = commentApprovalAllowedFor(
      policy,
      i.matchedRules,
      ctx.author.login,
      ctx.author.login,
    );
    const command = `comment \`/review-orchestrator approve ${ctx.headSha.slice(0, 7)}\``;
    reason = !selfApprovalEnabled(policy)
      ? "maintainer approval required: the author is the only maintainer and approval.self is never, so their own approval does not count; another maintainer must approve (or an admin can bypass the rule)"
      : commentAllowed
        ? buttons
          ? `${limit}; ${command} or use the Approve button on this check (see the pull request comment)`
          : `${limit}; ${command} (see the pull request comment)`
        : buttons
          ? `${limit}, so use the Approve button on this check`
          : `${limit}. Let coding agents open pull requests under their own identity, or use the GitHub App's Approve button (see the docs)`;
  } else if (buttons) {
    reason =
      "maintainer approval required: approve the pull request or use the Approve button on this check";
  }
  return { approved: false, approvals: [], reason };
}
