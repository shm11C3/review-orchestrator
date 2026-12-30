import type { ModelsWithheld, PullRequestContext } from "../core/types.js";
import type { GitHubPort, RepoRef } from "../github/port.js";
import type { Policy } from "../policy/schema.js";

/**
 * Why the models are not used for this pull request, or undefined when they are
 * (`model_use`, ADR 0031). A pull request qualifies when its author is listed and every
 * commit is by a listed author. What cannot be checked does not qualify.
 */
export async function modelsWithheld(
  gh: Pick<GitHubPort, "listCommits">,
  repo: RepoRef,
  ctx: Pick<PullRequestContext, "author" | "headSha" | "number">,
  policy: Pick<Policy, "model_use">,
  log: (m: string) => void = () => {},
): Promise<ModelsWithheld | undefined> {
  const use = policy.model_use;
  if (!use) return undefined;
  const authors = new Set(use.authors.map((l) => l.toLowerCase()));
  if (!authors.has(ctx.author.login.toLowerCase())) return { reason: "author" };
  const committers = new Set([...authors, ...use.commit_authors.map((l) => l.toLowerCase())]);
  try {
    const { commits, truncated } = await gh.listCommits(repo, ctx.number);
    if (commits.some((c) => !committers.has(c.authorLogin?.toLowerCase() ?? ""))) {
      return { reason: "commits" };
    }
    // The list must be of the head that is judged, and complete.
    if (truncated || !commits.some((c) => c.sha === ctx.headSha)) return { reason: "unknown" };
    return undefined;
  } catch (e) {
    log(`could not list commits for model_use: ${(e as Error).message}`);
    return { reason: "unknown" };
  }
}
