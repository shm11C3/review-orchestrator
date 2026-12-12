/**
 * `init --suggest`: a draft of path rules from where recent merged pull requests changed
 * files. Pure; the caller reads the pull requests and prints the result. It proposes, the
 * user decides: nothing here is written to a policy.
 */
import { isLevel, type Level } from "../core/levels.js";
import type { GitHubPort, RepoRef } from "../github/port.js";

export interface PullPaths {
  number: number;
  paths: string[];
}

/**
 * Directories that hold the code of one unit in a repository with several (a monorepo's
 * packages) or the whole project (`src`): the second level is what distinguishes them.
 */
const SPLIT_CONTAINERS = new Set([
  "packages",
  "apps",
  "crates",
  "libs",
  "services",
  "modules",
  "plugins",
  "workspaces",
  "src",
  "lib",
  "internal",
  "pkg",
  "cmd",
]);

/** The heuristics. A directory is judged by its own name only. */
const TEST_DIRS = new Set(["test", "tests", "__tests__", "spec", "specs", "e2e", "__mocks__"]);
const DOC_DIRS = new Set(["doc", "docs", "documentation"]);
const CI_DIRS = new Set([
  ".github",
  ".circleci",
  ".buildkite",
  ".gitlab",
  "ci",
  "deploy",
  "deployment",
  "infra",
  "infrastructure",
  "terraform",
  "k8s",
  "helm",
  "charts",
]);
/** Covered by rules every starter policy already has, so nothing is proposed for them. */
const ALREADY_COVERED = new Set([".github", "docs"]);

export type Heuristic = "tests" | "docs" | "ci-release" | "default";

export interface Group {
  /** Directory, `a` or `a/b`. */
  dir: string;
  name: string;
  /** Pull requests that changed at least one file in it. */
  prs: number;
  /** Changed-file entries in it, across those pull requests. */
  files: number;
  heuristic: Heuristic;
  level: Level;
  /** Already covered by the rules of the starter policy; shown as evidence only. */
  covered: boolean;
}

export interface SuggestResult {
  totalPrs: number;
  groups: Group[];
  /** Changed files directly in the repository root or a container, which no directory rule covers. */
  looseFiles: number;
  /** Directories left out of `groups` for being touched by the fewest pull requests. */
  omitted: number;
}

/** `a` for most directories, `a/b` below a container such as `packages` or `src`. */
export function groupKey(path: string): string | null {
  const parts = path.split("/");
  const [first, second] = parts;
  if (!first || parts.length < 2) return null; // a file in the root
  if (SPLIT_CONTAINERS.has(first)) {
    return second && parts.length >= 3 ? `${first}/${second}` : null; // a file directly in the container
  }
  return first;
}

export function classify(dir: string, defaultLevel: Level): { heuristic: Heuristic; level: Level } {
  const last = dir.split("/").at(-1)?.toLowerCase() ?? "";
  if (CI_DIRS.has(dir.split("/")[0]?.toLowerCase() ?? "")) {
    return { heuristic: "ci-release", level: "L4" };
  }
  if (TEST_DIRS.has(last)) return { heuristic: "tests", level: "L1" };
  if (DOC_DIRS.has(last)) return { heuristic: "docs", level: "L0" };
  return { heuristic: "default", level: defaultLevel };
}

const MAX_GROUPS = 15;

export function analyzePulls(pulls: PullPaths[], defaultLevel: Level): SuggestResult {
  const byDir = new Map<string, { prs: Set<number>; files: number }>();
  let looseFiles = 0;
  for (const pull of pulls) {
    for (const path of pull.paths) {
      const key = groupKey(path);
      if (!key) {
        looseFiles++;
        continue;
      }
      const entry = byDir.get(key) ?? { prs: new Set<number>(), files: 0 };
      entry.prs.add(pull.number);
      entry.files++;
      byDir.set(key, entry);
    }
  }
  const all: Group[] = [...byDir.entries()]
    .map(([dir, e]) => ({
      dir,
      name: dirRuleName(dir),
      prs: e.prs.size,
      files: e.files,
      ...classify(dir, defaultLevel),
      covered: ALREADY_COVERED.has(dir),
    }))
    .toSorted((a, b) => b.prs - a.prs || b.files - a.files || a.dir.localeCompare(b.dir));
  return {
    totalPrs: pulls.length,
    groups: all.slice(0, MAX_GROUPS),
    looseFiles,
    omitted: Math.max(0, all.length - MAX_GROUPS),
  };
}

function dirRuleName(dir: string): string {
  return dir.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "root";
}

const REASON: Record<Heuristic, string> = {
  tests: "test directory: low risk",
  docs: "documentation directory: no review needed",
  "ci-release": "CI, release or infrastructure directory: critical",
  default: "no heuristic applies: left at default_level, raise or lower it yourself",
};

/** The `default_level` of an existing policy text, else L2. */
export function defaultLevelOf(policyText: string | null): Level {
  const m = /^default_level:\s*(L[0-4])\b/m.exec(policyText ?? "");
  return m && isLevel(m[1]) ? m[1] : "L2";
}

/** The draft as text: a `rules:` YAML block with the evidence beside each rule. */
export function renderSuggestion(
  result: SuggestResult,
  meta: { repo: RepoRef; limit: number; defaultLevel: Level },
): string {
  const { totalPrs } = result;
  const lines = [
    `# Draft rules from the last ${totalPrs} merged pull requests of ${meta.repo.owner}/${meta.repo.repo} (asked for ${meta.limit}).`,
    "# Read-only: nothing was written. Review the rules, then paste the ones you want under",
    "# `rules:` in .review-policy.yaml. Per file the strictest matching rule wins.",
    `# Heuristics, by directory name: tests -> L1, docs -> L0, CI/release/infrastructure -> L4,`,
    `# anything else -> default_level (${meta.defaultLevel}), left commented out. Evidence: the number of`,
    `# the ${totalPrs} pull requests that changed files in the directory.`,
    "# The starter policy already covers .github/workflows, release and signing files,",
    "# lockfiles and docs/**, so those are not proposed again.",
    "rules:",
  ];
  const proposed = result.groups.filter((g) => !g.covered);
  let active = 0;
  for (const g of proposed) {
    const share = totalPrs ? Math.round((g.prs / totalPrs) * 100) : 0;
    const evidence = `${g.prs} of ${totalPrs} PRs (${share}%), ${g.files} files`;
    const rule = [
      `- name: ${g.name}`,
      `  paths: ["${g.dir}/**"]`,
      `  level: ${g.level}`,
      ...(g.level === "L4"
        ? ["  floor: L4", "  # add require_human: true once a reviewer with adapter: human exists"]
        : []),
    ];
    const keep = g.heuristic !== "default";
    if (keep) active++;
    lines.push(`  # ${g.dir}/ - ${evidence}; ${REASON[g.heuristic]}`);
    for (const l of rule) lines.push(keep ? `  ${l}` : `  # ${l}`);
  }
  // With every proposal commented out, a bare `rules:` would parse as null, not a list.
  if (active === 0) lines.push("  []");
  const covered = result.groups.filter((g) => g.covered);
  if (covered.length) {
    lines.push(
      "",
      `# Already covered by the starter rules: ${covered.map((g) => `${g.dir}/ (${g.prs} PRs)`).join(", ")}`,
    );
  }
  if (result.omitted) {
    lines.push(`# ${result.omitted} more directories were changed by fewer pull requests.`);
  }
  if (result.looseFiles) {
    lines.push(
      `# ${result.looseFiles} changed files sit in the repository root or directly in a source container; they get default_level.`,
    );
  }
  return lines.join("\n");
}

export function parseGitHubRemote(url: string): RepoRef | null {
  const m = /github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(url.trim());
  return m?.[1] && m[2] ? { owner: m[1], repo: m[2] } : null;
}

/**
 * The changed paths of the last `limit` merged pull requests, read-only through the same
 * GitHub calls `replay` uses (list, get, files). Up to three times `limit` closed pull
 * requests are looked at; unmerged ones are skipped and the rest are ordered by merge
 * time, because the list is ordered by last update and an old PR with a new comment would
 * otherwise displace a recently merged one.
 */
export async function collectMergedPulls(
  gh: Pick<GitHubPort, "listPullNumbers" | "getPull" | "listFiles">,
  repo: RepoRef,
  limit: number,
  log: (m: string) => void = () => undefined,
): Promise<PullPaths[]> {
  const closed = await gh.listPullNumbers(repo, { state: "closed", limit: limit * 3 });
  const merged: { number: number; mergedAt: string }[] = [];
  for (const number of closed) {
    try {
      const pull = await gh.getPull(repo, number);
      if (pull.mergedAt) merged.push({ number, mergedAt: pull.mergedAt });
    } catch (e) {
      log(`#${number}: skipped (${e instanceof Error ? e.message : String(e)})`);
    }
  }
  merged.sort((a, b) => b.mergedAt.localeCompare(a.mergedAt));
  const out: PullPaths[] = [];
  for (const { number } of merged.slice(0, limit)) {
    try {
      const { files } = await gh.listFiles(repo, number);
      out.push({ number, paths: files.map((f) => f.path) });
    } catch (e) {
      log(`#${number}: skipped (${e instanceof Error ? e.message : String(e)})`);
    }
  }
  return out;
}
