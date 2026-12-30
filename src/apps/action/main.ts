import { readFileSync } from "node:fs";
import * as core from "@actions/core";
import type { Decision } from "../../core/types.js";
import { handlePullRequest } from "../../engine/handle.js";
import { mergeFromEvent, recordMerge } from "../../engine/merge.js";
import { isPolicyProblem, reportPolicyError } from "../../engine/report-error.js";
import { loadPolicy } from "../../policy/load.js";
import { AwsQueue } from "../../queue/aws.js";
import { collectResults } from "../../queue/collect.js";
import type { JobBoard } from "../../queue/port.js";
import { OctokitPort } from "../../github/octokit.js";
import { runClaudeAuthCheck } from "./anthropic-check.js";
import { provideAnthropicIdentityToken } from "./anthropic-oidc.js";
import { resolveIdentity } from "./identity.js";

const SUPPORTED = new Set([
  "issue_comment",
  "pull_request",
  "pull_request_target",
  "pull_request_review",
  "schedule",
  "workflow_dispatch",
]);

function prNumberFromEvent(name: string, payload: Record<string, unknown>): number | null {
  if (name === "workflow_dispatch") {
    const n = Number((payload.inputs as Record<string, unknown> | undefined)?.["pr-number"]);
    return Number.isInteger(n) && n > 0 ? n : null;
  }
  if (name === "issue_comment") {
    // Only comments on pull requests; the approval itself is checked against the policy.
    const issue = payload.issue as { number?: number; pull_request?: unknown } | undefined;
    return issue?.pull_request && issue.number ? issue.number : null;
  }
  const pr = payload.pull_request as { number?: number } | undefined;
  return pr?.number ?? null;
}

async function main(): Promise<void> {
  // Verifies the Claude credential from this very workflow run; handles no pull request.
  if (core.getBooleanInput("check-claude-auth")) {
    await runClaudeAuthCheck(process.env);
    return;
  }
  const policyPath = core.getInput("policy-path") || ".review-policy.yaml";
  const dryRun = core.getBooleanInput("dry-run");
  const builtinPolicyWhenMissing = core.getBooleanInput("builtin-policy-when-missing");
  const eventName = process.env.GITHUB_EVENT_NAME ?? "";
  const [owner, repoName] = (process.env.GITHUB_REPOSITORY ?? "").split("/");
  if (!owner || !repoName) throw new Error("GITHUB_REPOSITORY is not set");
  if (!SUPPORTED.has(eventName)) {
    core.info(`event ${eventName} is not handled; nothing to do`);
    return;
  }
  const payload = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH ?? "", "utf8")) as Record<
    string,
    unknown
  >;
  // A schedule collects what the worker finished after the run that asked had ended.
  const collect = eventName === "schedule";
  const number = prNumberFromEvent(eventName, payload);
  if (!number && !collect) {
    core.info("no pull request number in the event; nothing to do");
    return;
  }

  // A merged pull request only gets its merge recorded; it is never reviewed again.
  const merged = mergeFromEvent(eventName, payload);
  if (merged === "ignore") {
    core.info("pull request closed without merging; nothing to do");
    return;
  }
  if (merged && dryRun) {
    core.info(`dry run: not recording the merge of #${number}`);
    return;
  }

  const identity = await resolveIdentity(
    {
      githubToken: core.getInput("github-token"),
      appId: core.getInput("app-id"),
      appSlug: core.getInput("app-slug"),
      appPrivateKey: core.getInput("app-private-key"),
      owner,
      repo: repoName,
      ...(process.env.GITHUB_API_URL ? { apiUrl: process.env.GITHUB_API_URL } : {}),
    },
    { setSecret: core.setSecret },
  );
  const gh = new OctokitPort(identity.token, process.env.GITHUB_API_URL, identity.app);
  core.info(`acting as ${identity.botLogin}`);
  try {
    if (collect) {
      const repo = { owner, repo: repoName };
      const board = await scheduledBoard(gh, repo, policyPath);
      if (!board || dryRun) {
        core.info(dryRun ? "dry run: nothing collected" : "no queue to collect results from");
        return;
      }
      const { handled, failed } = await collectResults({
        board,
        gh,
        repo,
        log: (m) => core.warning(m),
        handle: (n) =>
          handle(
            gh,
            identity.botLogin,
            policyPath,
            false,
            builtinPolicyWhenMissing,
            owner,
            repoName,
            n,
            { existingOnly: false },
          ),
      });
      core.info(
        handled.length > 0
          ? `collected results for ${handled.map((n) => `#${n}`).join(", ")}`
          : "no new results",
      );
      if (failed.length > 0) throw new Error(`failed for ${failed.map((n) => `#${n}`).join(", ")}`);
      return;
    }
    if (!number) return;
    if (merged) {
      const recorded = await recordMerge({
        gh,
        repo: { owner, repo: repoName },
        number,
        ...merged,
        log: (m) => core.info(m),
      });
      core.info(
        recorded
          ? `PR #${number}: merge by ${merged.by} recorded in the decision log`
          : `PR #${number}: no merge to record`,
      );
      return;
    }

    const tokenRefresher = await provideAnthropicIdentityToken(process.env);
    try {
      await handle(
        gh,
        identity.botLogin,
        policyPath,
        dryRun,
        builtinPolicyWhenMissing,
        owner,
        repoName,
        number,
        {
          // These runs have no Claude credential: they fold approvals and reviews into the
          // decision the pull request run recorded, and never decide on their own.
          existingOnly: eventName === "issue_comment" || eventName === "pull_request_review",
        },
      );
    } finally {
      tokenRefresher.stop();
    }
  } finally {
    const { requests, rest } = gh.usage;
    core.info(
      `GitHub API: ${requests} request(s)${rest ? `, ${rest.remaining} of ${rest.limit} REST requests left this hour` : ""}`,
    );
    // The token expires within the hour anyway.
    await identity.revoke().catch((e: unknown) => {
      core.info(`could not revoke the App token: ${(e as Error).message}`);
    });
  }
}

/** The queue named by the default branch's policy, when this run has credentials for it. */
async function scheduledBoard(
  gh: OctokitPort,
  repo: { owner: string; repo: string },
  policyPath: string,
): Promise<JobBoard | null> {
  if (!process.env.AWS_ACCESS_KEY_ID) return null;
  const { sha } = await gh.getDefaultBranchHead(repo);
  const text = await gh.getFileText(repo, policyPath, sha);
  const queue = text === null ? undefined : loadPolicy(text, process.env).policy.queue;
  return queue ? new AwsQueue(queue) : null;
}

async function handle(
  gh: OctokitPort,
  botLogin: string,
  policyPath: string,
  dryRun: boolean,
  builtinPolicyWhenMissing: boolean,
  owner: string,
  repoName: string,
  number: number,
  { existingOnly }: { existingOnly: boolean },
): Promise<Decision | null> {
  const repo = { owner, repo: repoName };
  try {
    const result = await handlePullRequest({
      gh,
      repo,
      number,
      env: process.env,
      policyPath,
      dryRun,
      builtinPolicyWhenMissing,
      // As github-actions[bot], `approval.bot` also needs the repository setting "Allow
      // GitHub Actions to create and approve pull requests" (spec §17.2).
      botLogin,
      existingOnly,
      log: (m) => core.info(m),
    });
    if ("skipped" in result) {
      core.info(`PR #${number}: ${result.skipped}`);
      return null;
    }
    const d = result.decision;
    core.setOutput("level", d.resolution.finalLevel);
    core.setOutput("gate", d.gate.enforcedConclusion);
    core.setOutput("downgrade", d.resolution.downgrade.reason);
    core.info(
      `PR #${number}: ${d.rule.level} -> ${d.resolution.finalLevel} (${d.resolution.downgrade.reason}), gate ${d.gate.enforcedConclusion}${result.reused ? " [reused decision]" : ""}`,
    );
    return d;
  } catch (e) {
    if (isPolicyProblem(e)) await reportPolicyError(gh, repo, number, e, core.warning);
    throw e;
  }
}

main().catch((e: unknown) => {
  core.setFailed(e instanceof Error ? e.message : String(e));
});
