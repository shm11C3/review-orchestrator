import { matchesAny, pathsOf } from "../core/glob.js";
import type { ChangedFile, PullRequestContext } from "../core/types.js";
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

/** `uses: owner/repo[/path]@ref`, as a step key or a list item, with an optional comment. */
const USES_LINE = /^\s*(?:-\s+)?uses:\s*(["']?)([^\s"'@]+)@([^\s"'#]+)\1\s*(?:#.*)?$/;
/** An `actions.lock` (gh actions-lock) entry: a list item or a map key naming `action@ref`. */
const LOCK_ENTRY = /^\s*-\s+(["']?)([^\s"'@]+)@([^\s"']+)\1\s*$/;
const LOCK_KEY = /^\s*(["']?)([^\s"'@]+)@([^\s"']+)\1:\s*$/;
/** An `actions.lock` field that changes with the ref. */
const LOCK_FIELD = /^\s*(ref|commit):\s*(["']?)[^\s"']+\2\s*$/;

/** What a changed line pins: the action name for an entry, the field name for a field. */
function refLineKey(line: string, inLock: boolean): string | null {
  if (!inLock) {
    const m = USES_LINE.exec(line);
    return m && !m[2]!.startsWith(".") ? `uses:${m[2]}` : null;
  }
  const entry = LOCK_ENTRY.exec(line) ?? LOCK_KEY.exec(line);
  if (entry) return `${LOCK_ENTRY.test(line) ? "entry" : "key"}:${entry[2]}`;
  const field = LOCK_FIELD.exec(line);
  return field ? `field:${field[1]}` : null;
}

/**
 * Every changed line moves an existing action to another ref and nothing else: each
 * removed line pairs, in order, with an added line that pins the same action (or the same
 * `actions.lock` field) to a different ref. No action is added or removed, and no other
 * line changes.
 */
function refBumpOnly(f: ChangedFile): boolean {
  if (f.status !== "modified" || f.patch === undefined) return false;
  const inLock = f.path.split("/").at(-1) === "actions.lock";
  const { added, removed } = splitPatch(f.patch);
  if (added.length === 0 || added.length !== removed.length) return false;
  return removed.every((line, i) => {
    const next = added[i]!;
    const key = refLineKey(line, inLock);
    return key !== null && key === refLineKey(next, inLock) && line !== next;
  });
}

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

  action_ref_only: (ctx) => nonEmpty(ctx) && ctx.files.every(refBumpOnly),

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
