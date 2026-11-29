import { matchesAny, pathsOf } from "../core/glob.js";
import type { PullRequestContext } from "../core/types.js";
import type { CheckerId, Policy } from "../policy/schema.js";

/**
 * Deterministic evidence checkers (spec §6.3). They only read data returned by the
 * GitHub API and never execute code from the pull request. Any doubt returns false.
 */
export type Checker = (ctx: PullRequestContext, policy: Policy) => boolean;

function nonEmpty(ctx: PullRequestContext): boolean {
  return ctx.files.length > 0 && !ctx.filesTruncated;
}

function allPathsMatch(ctx: PullRequestContext, patterns: readonly string[]): boolean {
  return nonEmpty(ctx) && ctx.files.every((f) => pathsOf(f).every((p) => matchesAny(p, patterns)));
}

/** Added and removed lines of a unified diff, without the +/- marker. */
export function splitPatch(patch: string): { added: string[]; removed: string[] } {
  const added: string[] = [];
  const removed: string[] = [];
  for (const line of patch.split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) added.push(line.slice(1));
    else if (line.startsWith("-")) removed.push(line.slice(1));
  }
  return { added, removed };
}

const stripWs = (s: string) => s.replace(/\s+/g, "");

export const checkers: Record<CheckerId, Checker> = {
  docs_only: (ctx, p) => allPathsMatch(ctx, p.paths.docs_paths),

  test_only: (ctx, p) => allPathsMatch(ctx, p.paths.test_paths),

  lockfile_only: (ctx, p) => allPathsMatch(ctx, p.paths.lockfiles),

  rename_only: (ctx) =>
    nonEmpty(ctx) &&
    ctx.files.every((f) => f.status === "renamed" && f.changes === 0 && f.previousPath),

  whitespace_only: (ctx) =>
    nonEmpty(ctx) &&
    ctx.files.every((f) => {
      if (f.status !== "modified" || f.patch === undefined) return false;
      const { added, removed } = splitPatch(f.patch);
      if (added.length === 0 && removed.length === 0) return false;
      return stripWs(added.join("")) === stripWs(removed.join(""));
    }),

  small_diff: (ctx, p) =>
    nonEmpty(ctx) &&
    ctx.files.reduce((n, f) => n + f.additions + f.deletions, 0) <=
      (p.downgrade?.small_diff_lines ?? 20),
};

export function runCheckers(ctx: PullRequestContext, policy: Policy): Record<CheckerId, boolean> {
  return Object.fromEntries(
    Object.entries(checkers).map(([id, fn]) => {
      let ok = false;
      try {
        ok = fn(ctx, policy);
      } catch {
        ok = false;
      }
      return [id, ok];
    }),
  ) as Record<CheckerId, boolean>;
}
