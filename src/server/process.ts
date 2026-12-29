import { handlePullRequest } from "../engine/handle.js";
import { isPolicyProblem, reportPolicyError } from "../engine/report-error.js";
import type { GitHubPort, RepoRef } from "../github/port.js";
import type { ServerConfig } from "./config.js";
import type { PrState } from "./types.js";

export interface ProcessDeps {
  config: ServerConfig;
  /** A GitHub client acting as the App's installation. */
  portFor: (installationId: number) => Promise<GitHubPort>;
  /** Run this PR again at the given time (replaces any earlier schedule). */
  schedule: (at: Date) => Promise<void>;
  now?: () => Date;
  log?: (m: string) => void;
}

/**
 * Re-evaluate one pull request as the GitHub App. Returns the state to keep: clicks that
 * were folded into the decision are dropped, since the check run now records them.
 */
export async function processPullRequest(state: PrState, deps: ProcessDeps): Promise<PrState> {
  const { config } = deps;
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? (() => {});
  if (!state.repo || !state.installationId || !state.number) return state;
  const repo: RepoRef = state.repo;
  const gh = await deps.portFor(state.installationId);

  try {
    const result = await handlePullRequest({
      gh,
      repo,
      number: state.number,
      env: config.env,
      builtinPolicyWhenMissing: true,
      botLogin: `${config.appSlug}[bot]`,
      buttonsAvailable: true,
      clicks: state.clicks,
      now,
      log,
      debounce: async (seconds) => {
        const seenAt = state.headSeenAt ? Date.parse(state.headSeenAt) : now().getTime();
        const readyAt = seenAt + seconds * 1000;
        if (now().getTime() >= readyAt) return "ready";
        await deps.schedule(new Date(readyAt));
        return "wait";
      },
      awaitReviewer: async (deadline) => {
        await deps.schedule(deadline);
        return "wait";
      },
    });
    const head = result.decision.headSha;
    // Recorded approvals live in the check run now; keep only clicks for a newer head.
    return {
      ...state,
      headSha: state.headSha ?? head,
      headSeenAt: state.headSeenAt ?? now().toISOString(),
      clicks: state.clicks.filter((c) => c.headSha !== head),
    };
  } catch (e) {
    if (isPolicyProblem(e)) {
      await reportPolicyError(gh, repo, state.number, e, log);
      log(`policy error on ${repo.owner}/${repo.repo}#${state.number}: ${e.message}`);
      return state;
    }
    throw e;
  }
}
