import type { Decision } from "../core/types.js";
import type { GitHubPort, RepoRef } from "../github/port.js";
import { instructionFiles, loadPolicy, policyHash } from "../policy/load.js";

/**
 * The policy is read from the PR's base commit, so a PR opened before a policy change is
 * still judged by the old one. Returns the default branch's policy when it differs, so the
 * check can say so. Costs one call when the base already is the default branch head, and
 * never fails the run: on any error the note is simply skipped.
 */
export async function newerDefaultBranchPolicy(args: {
  gh: GitHubPort;
  repo: RepoRef;
  baseSha: string;
  policyPath: string;
  usedHash: string;
  env: Record<string, string | undefined>;
  log: (m: string) => void;
}): Promise<Decision["policyDrift"]> {
  const { gh, repo, baseSha, policyPath, usedHash, env, log } = args;
  try {
    const head = await gh.getDefaultBranchHead(repo);
    if (head.sha === baseSha) return undefined;
    const text = await gh.getFileText(repo, policyPath, head.sha);
    if (text === null) return undefined;
    const files: { path: string; text: string }[] = [];
    for (const { path } of instructionFiles(loadPolicy(text, env).policy)) {
      const body = await gh.getFileText(repo, path, head.sha);
      if (body === null) return undefined;
      files.push({ path, text: body });
    }
    const hash = policyHash(text, files);
    return hash === usedHash ? undefined : { branch: head.branch, sha: head.sha, hash };
  } catch (e) {
    log(`could not compare with the default branch policy: ${(e as Error).message}`);
    return undefined;
  }
}
