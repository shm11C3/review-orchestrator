import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

/** Lockfile names of the common package managers; any of them, anywhere in the tree. */
export const LOCKFILES = [
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "Cargo.lock",
  "go.sum",
  "poetry.lock",
  "uv.lock",
  "Gemfile.lock",
  "composer.lock",
];

export interface Detected {
  lockfiles: string[];
  coderabbit: boolean;
  bots: string[];
  hasPolicy: boolean;
  hasWorkflow: boolean;
}

/** Look at the top of a repository checkout. Reads file names only. */
export function detectRepository(dir: string): Detected {
  const top = new Set(existsSync(dir) ? readdirSync(dir) : []);
  const has = (p: string) => existsSync(join(dir, p));
  const bots: string[] = [];
  if (has(".github/dependabot.yml") || has(".github/dependabot.yaml")) bots.push("dependabot[bot]");
  if (
    ["renovate.json", "renovate.json5", ".renovaterc", ".renovaterc.json"].some((f) =>
      top.has(f),
    ) ||
    has(".github/renovate.json")
  ) {
    bots.push("renovate[bot]");
  }
  return {
    lockfiles: LOCKFILES.filter((f) => top.has(f)),
    coderabbit: top.has(".coderabbit.yaml") || top.has(".coderabbit.yml"),
    bots,
    hasPolicy: top.has(".review-policy.yaml"),
    hasWorkflow: has(".github/workflows/review-orchestrator.yml"),
  };
}
