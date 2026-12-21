import type { GateState } from "../core/types.js";
import type { CheckRunWrite, CommitStatusState, GitHubPort, RepoRef } from "../github/port.js";

/** Name of the gate, shared by the check run and the commit status. */
export const CHECK_NAME = "review-gate";

const MAX_DESCRIPTION = 140;

export interface GateStatus {
  state: CommitStatusState;
  /** Short and fixed or taken from the policy gate; never model output. */
  description: string;
}

/**
 * Whether the gate is a final result: the check run is then `completed`. A gate that waits,
 * for reviewers or for a maintainer's approval, stays `in_progress`, so the pull request
 * shows it as waiting rather than failed. Both still hold a required check.
 */
export function gateCompleted(gate: GateState): boolean {
  return gate.conclusion !== "pending" && !awaitsApproval(gate);
}

function awaitsApproval(gate: GateState): boolean {
  return gate.conclusion === "action_required" && gate.awaitingMaintainer === true;
}

/**
 * The status that says the same as a gate state. Its description is the gate's headline
 * (who it waits for, what a maintainer must clear); older decisions have none. A gate that
 * only waits for a maintainer's approval is `pending`, not `failure`.
 */
export function statusForGate(gate: GateState): GateStatus {
  if (awaitsApproval(gate)) {
    return { state: "pending", description: gate.headline ?? "Waiting for maintainer approval" };
  }
  if (gate.headline) {
    const state = {
      pending: "pending",
      success: "success",
      neutral: "success",
      action_required: "failure",
    } as const;
    return { state: state[gate.conclusion], description: gate.headline };
  }
  switch (gate.conclusion) {
    case "pending":
      return { state: "pending", description: "Waiting for reviewers" };
    case "success":
      return { state: "success", description: "Review gate passed" };
    case "neutral":
      return { state: "success", description: "shadow mode: not enforced" };
    case "action_required":
      return {
        state: "failure",
        description: gate.reasons[0] ?? "Review gate: action required",
      };
  }
}

export const REVIEWING_STATUS: GateStatus = { state: "pending", description: "Reviewing" };
export const FAILED_STATUS: GateStatus = {
  state: "error",
  description: "review-orchestrator failed before it could decide",
};
export const POLICY_ERROR_STATUS: GateStatus = {
  state: "error",
  description: "Policy error: the review policy could not be loaded",
};

// One warning per port instance (one per run), however many writes fail.
const warned = new WeakSet<GitHubPort>();

/**
 * Write the `review-gate` check run and, with it, a commit status of the same name on the
 * same commit. Branch rules match a required check by name across the check suites of a
 * commit, and a check run made with the workflow token can land in a suite they do not
 * look at; a commit status belongs to no suite. Every gate write goes through here so the
 * two cannot disagree. The status is best effort: it never fails the run.
 */
export async function writeGate(
  gh: GitHubPort,
  repo: RepoRef,
  run: CheckRunWrite,
  status: GateStatus,
  log: (m: string) => void = () => {},
): Promise<number> {
  const id = await gh.writeCheckRun(repo, run);
  try {
    await gh.setCommitStatus(repo, run.headSha, {
      context: CHECK_NAME,
      state: status.state,
      description: status.description.slice(0, MAX_DESCRIPTION),
    });
  } catch (e) {
    if (!warned.has(gh)) {
      warned.add(gh);
      log(
        `could not set the ${CHECK_NAME} commit status: ${(e as Error).message}; grant statuses: write so branch rules can see the gate`,
      );
    }
  }
  return id;
}
