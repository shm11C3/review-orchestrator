import type { GitHubPort, RepoRef } from "../github/port.js";
import {
  instructionFiles,
  type LoadedPolicy,
  loadPolicy,
  PolicyError,
  policyHash,
} from "../policy/load.js";

export interface PullPolicy {
  loaded: LoadedPolicy;
  /** Contents of `triage.prompt.instructions_path`. */
  triageInstructions?: string;
  /** Contents of each reviewer's `prompt.instructions_path` file, by reviewer name. */
  reviewerInstructions: Record<string, string>;
}

/**
 * A policy with the instruction files it names. They are part of the policy: read from the
 * same base commit, and folded into the hash so changing one recomputes decisions.
 */
export async function withInstructionFiles(o: {
  gh: Pick<GitHubPort, "getFileText">;
  repo: RepoRef;
  baseSha: string;
  text: string;
  env: Record<string, string | undefined>;
  /** Read the files from local disk instead of the base commit (the CLI). */
  readLocalFile?: (path: string) => string | null;
}): Promise<PullPolicy> {
  const { gh, repo, baseSha, text: policyText, readLocalFile } = o;
  let loaded = loadPolicy(policyText, o.env);
  const files: { path: string; text: string }[] = [];
  for (const { path, label } of instructionFiles(loaded.policy)) {
    const text = readLocalFile ? readLocalFile(path) : await gh.getFileText(repo, path, baseSha);
    if (text === null) {
      throw new PolicyError("policy failed validation", [
        `${label}: ${path} does not exist${readLocalFile ? "" : ` on the base branch (${baseSha.slice(0, 7)})`}`,
      ]);
    }
    files.push({ path, text });
  }
  const textOf = (path: string | undefined) => files.find((f) => f.path === path)?.text;
  const triageInstructions = textOf(loaded.policy.triage?.prompt?.instructions_path);
  const reviewerInstructions: Record<string, string> = {};
  for (const [name, cfg] of Object.entries(loaded.policy.reviewers)) {
    const text = textOf("prompt" in cfg ? cfg.prompt?.instructions_path : undefined);
    if (text !== undefined) reviewerInstructions[name] = text;
  }
  if (files.length > 0) loaded = { ...loaded, hash: policyHash(policyText, files) };
  return {
    loaded,
    reviewerInstructions,
    ...(triageInstructions === undefined ? {} : { triageInstructions }),
  };
}
