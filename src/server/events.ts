import { CODERABBIT_APPROVE_COMMAND } from "../adapters/coderabbit.js";
import { extractDecision } from "../core/decision.js";
import { CHECK_NAME } from "../engine/publish.js";
import type { Job } from "./types.js";

type Payload = Record<string, unknown> & {
  action?: string;
  installation?: { id?: number };
  repository?: { full_name?: string };
  sender?: { login?: string; type?: string };
};

const PR_ACTIONS = new Set(["opened", "synchronize", "reopened", "ready_for_review", "edited"]);
const REVIEW_ACTIONS = new Set(["submitted", "dismissed"]);
export const COMMENT_APPROVAL_PREFIX = "/review-orchestrator approve";

function repoOf(p: Payload): { owner: string; repo: string } | null {
  const [owner, repo] = (p.repository?.full_name ?? "").split("/");
  return owner && repo ? { owner, repo } : null;
}

/**
 * Turn a webhook into a job, or null when the event needs no work. Only the shape of the
 * payload is checked here; who may approve is checked against the policy later.
 */
export function jobFromEvent(
  event: string,
  p: Payload,
  opts: { appId: number; now: Date },
): Job | null {
  const repo = repoOf(p);
  const installationId = p.installation?.id;
  if (!repo || !installationId) return null;
  const reason = `${event}.${p.action ?? ""}`;

  if (event === "pull_request" && PR_ACTIONS.has(p.action ?? "")) {
    const pr = p.pull_request as { number?: number; head?: { sha?: string } } | undefined;
    if (!pr?.number) return null;
    return {
      repo,
      installationId,
      number: pr.number,
      ...(pr.head?.sha ? { headSha: pr.head.sha } : {}),
      reason,
    };
  }

  if (event === "pull_request_review" && REVIEW_ACTIONS.has(p.action ?? "")) {
    const pr = p.pull_request as { number?: number } | undefined;
    return pr?.number ? { repo, installationId, number: pr.number, reason } : null;
  }

  if (event === "check_run" && p.action === "requested_action") {
    const run = p.check_run as
      | {
          name?: string;
          head_sha?: string;
          app?: { id?: number };
          pull_requests?: { number?: number }[];
          output?: { summary?: string | null };
        }
      | undefined;
    const requested = p.requested_action as { identifier?: string } | undefined;
    if (run?.name !== CHECK_NAME || run.app?.id !== opts.appId) return null;
    if (requested?.identifier !== "approve" || !run.head_sha || !p.sender?.login) return null;
    // `pull_requests` is empty for PRs from forks; the embedded decision names the PR.
    const number = run.pull_requests?.[0]?.number ?? extractDecision(run.output?.summary)?.pr;
    if (!number) return null;
    return {
      repo,
      installationId,
      number,
      click: { by: p.sender.login, headSha: run.head_sha, at: opts.now.toISOString() },
      reason,
    };
  }

  if (event === "issue_comment" && p.action === "created") {
    // Our own comments (the approval guidance quotes the command) must not wake us up.
    if (p.sender?.type === "Bot" || p.sender?.login?.endsWith("[bot]")) return null;
    const issue = p.issue as { number?: number; pull_request?: unknown } | undefined;
    const body = (p.comment as { body?: string } | undefined)?.body ?? "";
    // `@coderabbitai approve` completes a waiting CodeRabbit step, so it needs a run too.
    const approval =
      body.includes(COMMENT_APPROVAL_PREFIX) || CODERABBIT_APPROVE_COMMAND.test(body);
    if (!issue?.number || !issue.pull_request || !approval) return null;
    return { repo, installationId, number: issue.number, reason };
  }

  return null;
}
