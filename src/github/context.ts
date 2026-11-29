import type { PullRequestContext } from "../core/types.js";
import type { GitHubPort, PullInfo, RepoRef } from "./port.js";

export function isBotLogin(login: string, type: string): boolean {
  return type === "Bot" || login.endsWith("[bot]");
}

export function toContext(
  r: RepoRef,
  pull: PullInfo,
  files: Awaited<ReturnType<GitHubPort["listFiles"]>>,
): PullRequestContext {
  return {
    repo: { owner: r.owner, name: r.repo },
    number: pull.number,
    title: pull.title,
    body: pull.body,
    author: {
      login: pull.authorLogin,
      association: pull.association,
      isBot: isBotLogin(pull.authorLogin, pull.authorType),
    },
    headSha: pull.headSha,
    baseSha: pull.baseSha,
    baseRef: pull.baseRef,
    isFork: pull.headRepoFullName !== pull.baseRepoFullName,
    draft: pull.draft,
    labels: pull.labels,
    files: files.files,
    filesTruncated: files.truncated,
  };
}

/** Collect everything through the API; the PR branch is never checked out. */
export async function collectContext(
  gh: GitHubPort,
  r: RepoRef,
  number: number,
): Promise<{ ctx: PullRequestContext; pull: PullInfo }> {
  const pull = await gh.getPull(r, number);
  const files = await gh.listFiles(r, number);
  return { ctx: toContext(r, pull, files), pull };
}
