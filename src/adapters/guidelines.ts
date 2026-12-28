import { matchesAny, pathsOf } from "../core/glob.js";
import type { ChangedFile } from "../core/types.js";
import type { GitHubPort, RepoRef } from "../github/port.js";
import type { ReviewerGuidelines } from "../policy/schema.js";

/** Most characters of repository rules sent with one review. */
export const MAX_GUIDELINE_CHARS = 60_000;

const AGENTS_FILE = "AGENTS.md";
const SYMLINK_MODE = "120000";

export interface Guideline {
  path: string;
  /** Globs of the files it applies to: the policy's, or the directory of an `AGENTS.md`. */
  appliesTo: string[];
  text: string;
}

export interface LoadedGuidelines {
  guidelines: Guideline[];
  /** Rule files that apply but were left out because they did not fit. */
  omitted: string[];
}

/** `AGENTS.md` in the directory of `path` and in every directory above it, nearest first. */
function agentsFilesFor(path: string): string[] {
  const dirs = path.split("/").slice(0, -1);
  const out: string[] = [];
  for (let n = dirs.length; n >= 0; n--) out.push([...dirs.slice(0, n), AGENTS_FILE].join("/"));
  return out;
}

/**
 * Rule files that apply to the changed files, most specific first, so that a budget cuts the
 * general ones: the files the policy names, then the `AGENTS.md` files by depth.
 */
export function guidelinePaths(files: readonly ChangedFile[], cfg: ReviewerGuidelines): string[] {
  const changed = files.flatMap((f) => pathsOf(f));
  const named = cfg.files
    .filter((g) => changed.some((p) => matchesAny(p, g.paths)))
    .map((g) => g.path);
  const agents = cfg.agents_md
    ? [...new Set(changed.flatMap(agentsFilesFor))].toSorted(
        (a, b) => b.split("/").length - a.split("/").length || (a < b ? -1 : 1),
      )
    : [];
  return [...new Set([...named, ...agents])];
}

/**
 * The repository's own rules for the changed files, read at the BASE commit: a pull request
 * cannot rewrite the rules it is reviewed by. Blobs are read through the tree, so a symlink
 * is skipped rather than followed and an excluded path is never fetched (ADR 0012).
 */
export async function loadGuidelines(o: {
  gh: GitHubPort;
  repo: RepoRef;
  baseSha: string;
  files: readonly ChangedFile[];
  config: ReviewerGuidelines;
  exclude: readonly string[];
}): Promise<LoadedGuidelines> {
  const wanted = guidelinePaths(o.files, o.config).filter((p) => !matchesAny(p, o.exclude));
  const result: LoadedGuidelines = { guidelines: [], omitted: [] };
  if (wanted.length === 0) return result;
  const { entries, truncated } = await o.gh.getTree(o.repo, o.baseSha);
  const blobs = new Map(
    entries.filter((e) => e.type === "blob" && e.mode !== SYMLINK_MODE).map((e) => [e.path, e.sha]),
  );
  const named = new Set(o.config.files.map((f) => f.path));
  let remaining = MAX_GUIDELINE_CHARS;
  for (const path of wanted) {
    const sha = blobs.get(path);
    const text = sha === undefined ? null : await o.gh.getBlobText(o.repo, sha);
    if (text === null) {
      // Most directories have no AGENTS.md. A file the policy names should exist, and a
      // truncated listing cannot tell, so those are reported.
      if (named.has(path) || truncated) result.omitted.push(path);
      continue;
    }
    if (text.trim() === "") continue;
    if (text.length > remaining) {
      result.omitted.push(path);
      continue;
    }
    remaining -= text.length;
    const globs = o.config.files.filter((f) => f.path === path).flatMap((f) => f.paths);
    const appliesTo = globs.length > 0 ? globs : [path.replace(/[^/]+$/, "**")];
    result.guidelines.push({ path, appliesTo, text });
  }
  return result;
}
