import type { Policy } from "../policy/schema.js";
import { matchesAny, pathsOf } from "./glob.js";
import type { ChangeSize, PullRequestContext } from "./types.js";

/**
 * How large the change is under `require_human_above`, or undefined when the policy has no
 * such limit. Lock files (`paths.lockfiles`) and `exclude` do not count. Deterministic: it
 * uses only GitHub's line counts, so it does not depend on what a reviewer could read.
 */
export function changeSize(
  ctx: Pick<PullRequestContext, "files" | "filesTruncated">,
  policy: Pick<Policy, "paths" | "require_human_above">,
): ChangeSize | undefined {
  const limit = policy.require_human_above;
  if (!limit) return undefined;
  const ignored = [...policy.paths.lockfiles, ...limit.exclude];
  // Both sides of a rename must be excluded: moving code into an excluded path still counts.
  const counted = ctx.files.filter((f) => !pathsOf(f).every((p) => matchesAny(p, ignored)));
  const lines = counted.reduce((n, f) => n + f.changes, 0);
  const files = counted.length;
  const above = [
    limit.changed_lines !== undefined && lines > limit.changed_lines
      ? `${lines} changed lines (limit ${limit.changed_lines})`
      : "",
    limit.changed_files !== undefined && files > limit.changed_files
      ? `${files} changed files (limit ${limit.changed_files})`
      : "",
    // The counts are a lower bound then, and GitHub lists thousands of files before it cuts.
    ctx.filesTruncated ? "more files than GitHub lists" : "",
  ].filter(Boolean);
  return { lines, files, ...(above.length > 0 ? { above: above.join(", ") } : {}) };
}
