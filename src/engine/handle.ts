import type { ButtonClick } from "../adapters/human.js";
import { buildAdapters } from "../adapters/index.js";
import type { ReviewerAdapter, RunContext } from "../adapters/types.js";
import { extractDecision } from "../core/decision.js";
import type { Decision } from "../core/types.js";
import { collectContext } from "../github/context.js";
import type { GitHubPort, RepoRef } from "../github/port.js";
import type { LlmClient } from "../llm/client.js";
import { hashPolicyText, type LoadedPolicy, loadPolicy, PolicyError } from "../policy/load.js";
import type { LlmConfig } from "../policy/schema.js";
import { BUILTIN_POLICY } from "../setup/starter.js";
import { decide } from "./decide.js";
import { progress } from "./progress.js";
import { CHECK_NAME, publish } from "./publish.js";

export const DEFAULT_POLICY_PATH = ".review-policy.yaml";

export interface HandleOptions {
  gh: GitHubPort;
  repo: RepoRef;
  number: number;
  env: Record<string, string | undefined>;
  policyPath?: string;
  /** Use this policy text instead of reading it from the base branch (CLI only). */
  policyText?: string;
  dryRun?: boolean;
  noLlm?: boolean;
  /**
   * Read files the policy refers to from local disk instead of the base branch. The CLI
   * uses this together with `policyText`.
   */
  readLocalFile?: (path: string) => string | null;
  /** Login the orchestrator acts as; enables `approval.bot`. */
  botLogin?: string;
  /** Running as the GitHub App: the Approve button can be shown and received. */
  buttonsAvailable?: boolean;
  /** Approve-button clicks received since the last run (GitHub App only). */
  clicks?: ButtonClick[];
  /** Use the built-in policy when the repository has no policy file (the Action does). */
  builtinPolicyWhenMissing?: boolean;
  /** Recompute the decision even if one exists for this head commit and policy. */
  fresh?: boolean;
  llmFactory?: (c: LlmConfig) => LlmClient;
  adapters?: Map<string, ReviewerAdapter>;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  /** Replaces the default sleep-based debounce (the App server schedules instead). */
  debounce?: RunContext["debounce"];
  log?: (m: string) => void;
}

export interface HandleResult {
  decision: Decision;
  reused: boolean;
  checkRunId?: number;
}

export class NoPolicyError extends Error {
  constructor(path: string, ref: string) {
    super(`no ${path} on the base branch (${ref.slice(0, 7)})`);
    this.name = "NoPolicyError";
  }
}

/**
 * Handle a pull request event end to end. The policy always comes from the base commit,
 * so a pull request cannot change the rules it is judged by.
 */
export async function handlePullRequest(opts: HandleOptions): Promise<HandleResult> {
  const log = opts.log ?? (() => {});
  const now = opts.now ?? (() => new Date());
  const { gh, repo } = opts;
  const { ctx } = await collectContext(gh, repo, opts.number);

  const policyPath = opts.policyPath ?? DEFAULT_POLICY_PATH;
  const fileText = opts.policyText ?? (await gh.getFileText(repo, policyPath, ctx.baseSha));
  if (fileText === null && !opts.builtinPolicyWhenMissing) {
    throw new NoPolicyError(policyPath, ctx.baseSha);
  }
  // Without a policy file, a built-in shadow policy labels risk and gates nothing.
  const policySource = fileText === null ? "builtin" : "file";
  let loaded: LoadedPolicy = loadPolicy(fileText ?? BUILTIN_POLICY, opts.env);

  // Instruction files (triage and LLM reviewers) are part of the policy: read from the same
  // base commit, and folded into the policy hash so changing one recomputes decisions.
  const readInstructions = async (path: string, label: string): Promise<string> => {
    const text = opts.readLocalFile
      ? opts.readLocalFile(path)
      : await gh.getFileText(repo, path, ctx.baseSha);
    if (text === null) {
      throw new PolicyError("policy failed validation", [
        `${label}: ${path} does not exist${opts.readLocalFile ? "" : ` on the base branch (${ctx.baseSha.slice(0, 7)})`}`,
      ]);
    }
    return text;
  };
  const baseHashInput = `${fileText}`;
  let hashInput = baseHashInput;
  let triageInstructions: string | undefined;
  const instructionsPath = loaded.policy.triage?.prompt?.instructions_path;
  if (instructionsPath) {
    triageInstructions = await readInstructions(
      instructionsPath,
      "triage.prompt.instructions_path",
    );
    hashInput = `${hashInput}\u0000${instructionsPath}\u0000${triageInstructions}`;
  }
  const reviewerInstructions: Record<string, string> = {};
  const byPath = new Map<string, string>();
  for (const [name, cfg] of Object.entries(loaded.policy.reviewers)) {
    const path = "prompt" in cfg ? cfg.prompt?.instructions_path : undefined;
    if (!path) continue;
    let text = byPath.get(path);
    if (text === undefined) {
      text = await readInstructions(path, `reviewers.${name}.prompt.instructions_path`);
      byPath.set(path, text);
      hashInput = `${hashInput}\u0000${path}\u0000${text}`;
    }
    reviewerInstructions[name] = text;
  }
  if (hashInput !== baseHashInput) loaded = { ...loaded, hash: hashPolicyText(hashInput) };

  const existing = opts.dryRun ? null : await gh.findCheckRun(repo, ctx.headSha, CHECK_NAME);
  const previous = extractDecision(existing?.summary);
  const reuse =
    !opts.fresh &&
    previous !== null &&
    previous.headSha === ctx.headSha &&
    previous.policyHash === loaded.hash;

  const decision = reuse
    ? (previous as Decision)
    : await decide({
        gh,
        repo,
        ctx,
        loaded,
        env: opts.env,
        noLlm: opts.noLlm ?? false,
        ...(triageInstructions !== undefined ? { triageInstructions } : {}),
        ...(opts.llmFactory ? { llmFactory: opts.llmFactory } : {}),
        now,
        log,
      });

  const run: RunContext = {
    gh,
    repo,
    ctx,
    policy: loaded.policy,
    env: opts.env,
    dryRun: opts.dryRun ?? false,
    now,
    debounce:
      opts.debounce ??
      (async (seconds) => {
        // In a GitHub Action: wait, then check whether a newer commit arrived. The
        // workflow's concurrency group also cancels this run when one does.
        const sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
        await sleep(seconds * 1000);
        const latest = await gh.getPull(repo, ctx.number);
        return latest.headSha === ctx.headSha ? "ready" : "superseded";
      }),
    log,
    clicks: opts.clicks ?? [],
    buttonsAvailable: opts.buttonsAvailable ?? false,
    ...(opts.botLogin ? { botLogin: opts.botLogin } : {}),
  };
  const adapters =
    opts.adapters ??
    buildAdapters(loaded.policy, opts.env, opts.llmFactory ?? undefined, log, reviewerInstructions);
  const updated = { ...(await progress(decision, run, adapters)), policySource } as Decision;

  if (opts.dryRun) return { decision: updated, reused: reuse };
  const checkRunId = await publish(gh, repo, ctx, updated, {
    ...(existing ? { existingCheckId: existing.id } : {}),
    policy: loaded.policy,
    ...(opts.botLogin ? { botLogin: opts.botLogin } : {}),
    buttonsAvailable: opts.buttonsAvailable ?? false,
    log,
  });
  return { decision: updated, reused: reuse, checkRunId };
}
