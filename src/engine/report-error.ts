import type { GitHubPort, RepoRef } from "../github/port.js";
import { PolicyError } from "../policy/load.js";
import { NoPolicyError } from "./handle.js";
import { CHECK_NAME, POLICY_ERROR_STATUS, writeGate } from "./gate-write.js";

export function isPolicyProblem(e: unknown): e is Error {
  return e instanceof NoPolicyError || e instanceof PolicyError;
}

/** A broken or missing policy must be visible on the PR, not only in a log. */
export async function reportPolicyError(
  gh: GitHubPort,
  repo: RepoRef,
  number: number,
  e: Error,
  log: (m: string) => void = () => {},
): Promise<void> {
  const pull = await gh.getPull(repo, number);
  await writeGate(
    gh,
    repo,
    {
      headSha: pull.headSha,
      name: CHECK_NAME,
      status: "completed",
      conclusion: "action_required",
      title: "Policy error",
      summary: `The review orchestrator could not load its policy.\n\n\`\`\`\n${e.message}\n\`\`\`\``,
    },
    POLICY_ERROR_STATUS,
    log,
  );
}
