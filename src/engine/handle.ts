import type { ButtonClick } from "../adapters/human.js";
import { buildAdapters } from "../adapters/index.js";
import type { ReviewerAdapter, RunContext } from "../adapters/types.js";
import { extractDecision } from "../core/decision.js";
import { levelNotJudged } from "../core/maintainer.js";
import { patchKey } from "../core/patch-key.js";
import { strategyFor } from "../core/strategy.js";
import type { Decision, ReviewStep } from "../core/types.js";
import { collectContext } from "../github/context.js";
import type { GitHubPort, RepoRef } from "../github/port.js";
import type { DecisionClientFactory } from "../llm/decision.js";
import type { LlmClient } from "../llm/client.js";
import { createLlmClient } from "../llm/index.js";
import { OwnWork } from "../llm/own-work.js";
import type { LoadedPolicy } from "../policy/load.js";
import { type LlmConfig, MODEL_ADAPTERS } from "../policy/schema.js";
import { AwsQueue } from "../queue/aws.js";
import { makeJob } from "../queue/job.js";
import type { JobBoard } from "../queue/port.js";
import { triageOnWorker } from "../queue/triage.js";
import { BUILTIN_POLICY } from "../setup/starter.js";
import { decide } from "./decide.js";
import { modelsWithheld } from "./model-access.js";
import { newerDefaultBranchPolicy } from "./policy-drift.js";
import { withInstructionFiles } from "./pull-policy.js";
import { progress } from "./progress.js";
import { CHECK_NAME, FAILED_STATUS, REVIEWING_STATUS, writeGate } from "./gate-write.js";
import { publish } from "./publish.js";
import { closeSupersededGates, placeholderMarker } from "./supersede.js";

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
  /**
   * Only advance the decision recorded for this head; never decide anew. For runs without
   * the credentials the decision needs, such as re-evaluation on comments and reviews.
   */
  existingOnly?: boolean;
  llmFactory?: (c: LlmConfig) => LlmClient;
  decisionClientFactory?: DecisionClientFactory;
  adapters?: Map<string, ReviewerAdapter>;
  /** The worker's queue. Default: the policy's, when the run has AWS credentials. */
  board?: JobBoard;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  /** Replaces the default sleep-based debounce (the App server schedules instead). */
  debounce?: RunContext["debounce"];
  /** Replaces the default sleep while a reviewer is awaited (same reason). */
  awaitReviewer?: NonNullable<RunContext["awaitReviewer"]>;
  log?: (m: string) => void;
}

export interface HandleResult {
  decision: Decision;
  reused: boolean;
  checkRunId?: number;
}

/** Returned instead of a result when `existingOnly` found no decision to advance. */
export interface HandleSkipped {
  skipped: string;
}

export class NoPolicyError extends Error {
  constructor(path: string, ref: string) {
    super(`no ${path} on the base branch (${ref.slice(0, 7)})`);
    this.name = "NoPolicyError";
  }
}

/**
 * A decision recorded before LLM reviews returned a verdict (ADR 0016) has completed LLM
 * steps without one; reusing it would let the gate pass without the verdict now required.
 */
export function hasLlmReviewWithoutVerdict(d: Decision, policy: LoadedPolicy["policy"]): boolean {
  return d.steps.some(
    (s) =>
      s.state === "completed" &&
      s.verdict === undefined &&
      MODEL_ADAPTERS.has(policy.reviewers[s.reviewer]?.adapter ?? ""),
  );
}

/** How often an awaited reviewer is looked at; each look costs a few API requests. */
export const AWAIT_POLL_MS = 60_000;

/** Earlier heads looked at for a decision to reuse; each costs one check run lookup. */
const MAX_EARLIER_HEADS = 5;

/**
 * A new head whose change is identical to an earlier head's (a rebase) takes over that
 * decision's completed reviews. Steps that did not complete run normally. The gate is
 * evaluated again for the new head, so approvals and the bot's review follow it.
 */
export function carryOver(
  previous: Decision,
  head: { headSha: string; baseSha: string },
  at: string,
): Decision {
  const note = `unchanged since ${previous.headSha.slice(0, 7)}`;
  const steps: ReviewStep[] = previous.steps.map((s, i) => {
    if (s.state === "completed") {
      return { ...s, note: [s.note, note].filter(Boolean).join("; ") };
    }
    // Not needed for the same change then, so not needed now.
    const settled =
      s.role === "cascade" && s.state === "skipped" && previous.steps[i - 1]?.state === "completed";
    return {
      reviewer: s.reviewer,
      role: s.role,
      state: settled ? "skipped" : "planned",
      ...(s.everyHead ? { everyHead: true } : {}),
    };
  });
  const { merge: _merge, policyDrift: _drift, ...rest } = previous;
  return {
    ...rest,
    headSha: head.headSha,
    baseSha: head.baseSha,
    carriedFrom: previous.headSha,
    steps,
    gate: {
      conclusion: "pending",
      enforcedConclusion: "pending",
      reasons: ["not evaluated yet"],
      humanRequired: false,
      humanApproved: false,
    },
    missCandidate: false,
    updatedAt: at,
  };
}

/** The newest earlier head's decision that reviewed the same change under the same policy. */
async function findCarryable(
  gh: GitHubPort,
  repo: RepoRef,
  number: number,
  headSha: string,
  key: string,
  loaded: LoadedPolicy,
  log: (m: string) => void,
): Promise<Decision | null> {
  try {
    const heads = (await gh.listEarlierHeads(repo, number, MAX_EARLIER_HEADS + 1))
      .filter((h) => h !== headSha)
      .slice(0, MAX_EARLIER_HEADS);
    for (const h of heads) {
      const d = extractDecision((await gh.findCheckRun(repo, h, CHECK_NAME))?.summary);
      if (
        d !== null &&
        d.pr === number &&
        d.headSha === h &&
        d.patchKey === key &&
        d.policyHash === loaded.hash &&
        d.steps.some((s) => s.state === "completed") &&
        !hasLlmReviewWithoutVerdict(d, loaded.policy) &&
        // A waiver depends on this head's commits (author and signature), which carrying
        // over would not check again.
        d.humanWaiver === undefined &&
        d.modelsWithheld === undefined
      ) {
        return d;
      }
    }
  } catch (e) {
    // Reusing is an optimisation: when it fails the change is reviewed again.
    log(`could not look for an earlier review of the same change: ${(e as Error).message}`);
  }
  return null;
}

const MAX_ERROR_LENGTH = 500;

async function startPlaceholder(
  gh: GitHubPort,
  repo: RepoRef,
  number: number,
  headSha: string,
  log: (m: string) => void,
): Promise<number | undefined> {
  try {
    return await writeGate(
      gh,
      repo,
      {
        headSha,
        name: CHECK_NAME,
        status: "in_progress",
        title: "Reviewing",
        summary: `review-orchestrator is deciding the review level and running the reviewers for \`${headSha.slice(0, 7)}\`.\n\n${placeholderMarker(number)}`,
      },
      REVIEWING_STATUS,
      log,
    );
  } catch (e) {
    // The placeholder is informational: without it the check appears at the end, as before.
    log(`could not create the in-progress check: ${(e as Error).message}`);
    return undefined;
  }
}

/**
 * Complete the placeholder as a failure (never neutral or success: those satisfy a required
 * check). Skipped when a decision was already published to it. Best effort.
 */
async function failPlaceholder(
  gh: GitHubPort,
  repo: RepoRef,
  headSha: string,
  id: number,
  error: unknown,
  log: (m: string) => void,
): Promise<void> {
  try {
    const current = await gh.findCheckRun(repo, headSha, CHECK_NAME);
    if (current?.id === id && extractDecision(current.summary) !== null) return;
    const message = (error instanceof Error ? error.message : String(error)).slice(
      0,
      MAX_ERROR_LENGTH,
    );
    await writeGate(
      gh,
      repo,
      {
        id,
        headSha,
        name: CHECK_NAME,
        status: "completed",
        conclusion: "failure",
        title: "Failed",
        summary: `review-orchestrator failed before it could decide.\n\n\`\`\`\n${message}\n\`\`\`\n\nRe-run the workflow to review this commit again.`,
      },
      FAILED_STATUS,
      log,
    );
  } catch (e) {
    log(`could not mark the in-progress check as failed: ${(e as Error).message}`);
  }
}

/**
 * Handle a pull request event end to end. The policy always comes from the base commit,
 * so a pull request cannot change the rules it is judged by.
 */
export function handlePullRequest(
  opts: HandleOptions & { existingOnly?: false },
): Promise<HandleResult>;
export function handlePullRequest(opts: HandleOptions): Promise<HandleResult | HandleSkipped>;
export async function handlePullRequest(
  opts: HandleOptions,
): Promise<HandleResult | HandleSkipped> {
  const log = opts.log ?? (() => {});
  const now = opts.now ?? (() => new Date());
  const { gh, repo } = opts;
  const { ctx } = await collectContext(gh, repo, opts.number);

  const policyPath = opts.policyPath ?? DEFAULT_POLICY_PATH;
  const fileText = opts.policyText ?? (await gh.getFileText(repo, policyPath, ctx.baseSha));
  if (fileText === null && !opts.builtinPolicyWhenMissing) {
    throw new NoPolicyError(policyPath, ctx.baseSha);
  }
  // Without a policy file, a built-in shadow policy labels the review level and gates nothing.
  const policySource = fileText === null ? "builtin" : "file";
  const { loaded, triageInstructions, reviewerInstructions } = await withInstructionFiles({
    gh,
    repo,
    baseSha: ctx.baseSha,
    text: fileText ?? BUILTIN_POLICY,
    env: opts.env,
    ...(opts.readLocalFile ? { readLocalFile: opts.readLocalFile } : {}),
  });

  const existing = opts.dryRun ? null : await gh.findCheckRun(repo, ctx.headSha, CHECK_NAME);
  const previous = extractDecision(existing?.summary);
  const reuse =
    !opts.fresh &&
    previous !== null &&
    previous.headSha === ctx.headSha &&
    previous.policyHash === loaded.hash &&
    !hasLlmReviewWithoutVerdict(previous, loaded.policy) &&
    // A failed triage at a level without a reviewer is asked again: no step is lost. Not
    // once a maintainer has approved, nor in a run without the model's credentials.
    (opts.existingOnly ||
      opts.noLlm ||
      (opts.clicks ?? []).length > 0 ||
      previous.gate.humanApproved ||
      previous.steps.length > 0 ||
      !levelNotJudged(
        loaded.policy,
        strategyFor(loaded.policy, previous.strategyLevel),
        previous.triage,
      ));

  if (opts.existingOnly && !reuse) {
    const sha = ctx.headSha.slice(0, 7);
    const skipped =
      previous !== null && previous.headSha === ctx.headSha
        ? "the policy changed since the decision; the pull request run decides it again"
        : `no decision for ${sha} yet; the pull request run decides it`;
    log(`skipped: ${skipped}`);
    return { skipped };
  }

  // The required check would otherwise stay "Expected" until the end of a run that can
  // take minutes. A placeholder has no embedded decision, so re-evaluation runs still skip.
  // A check run that already exists (an earlier decision or another run's placeholder)
  // is updated, never duplicated. A killed job (timeout) cannot complete it.
  const placeholderId =
    opts.dryRun || opts.existingOnly || reuse || existing
      ? undefined
      : await startPlaceholder(gh, repo, ctx.number, ctx.headSha, log);
  // Before the slow part (triage, reviews, debounce): the next push cancels this run, and
  // the run for that push then closes this head's gate in turn.
  if (!opts.dryRun && !opts.existingOnly) {
    await closeSupersededGates(gh, repo, ctx.number, ctx.headSha, log);
  }
  try {
    return await decideAndPublish();
  } catch (e) {
    if (placeholderId !== undefined) {
      await failPlaceholder(gh, repo, ctx.headSha, placeholderId, e, log);
    }
    throw e;
  }

  /** Claude Code on this machine takes a proof that the pull request is its owner's. */
  async function ownedFactory(): Promise<(c: LlmConfig) => LlmClient> {
    const { triage, reviewers } = loaded.policy;
    const here = [triage, ...Object.values(reviewers)].some(
      (c) => c?.adapter === "claude-code" && c.via !== "queue",
    );
    let own: OwnWork | undefined;
    if (here) {
      try {
        own = await OwnWork.verify(gh, { repo, number: ctx.number, headSha: ctx.headSha });
      } catch (e) {
        // Without a proof the models are unavailable, and a maintainer decides.
        log(`claude-code is not used: ${(e as Error).message}`);
      }
    }
    return (c) => createLlmClient(c, opts.env, own);
  }

  async function decideAndPublish(): Promise<HandleResult> {
    const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const queue = loaded.policy.queue;
    const board =
      opts.board ?? (queue && opts.env.AWS_ACCESS_KEY_ID ? new AwsQueue(queue) : undefined);
    const key = patchKey(ctx.files, ctx.filesTruncated);
    // Depends on this head's commits, so it is never carried over from an earlier one.
    const withheld = reuse ? undefined : await modelsWithheld(gh, repo, ctx, loaded.policy, log);
    const earlier =
      !reuse && !withheld && !opts.fresh && !opts.dryRun && previous === null && key !== undefined
        ? await findCarryable(gh, repo, ctx.number, ctx.headSha, key, loaded, log)
        : null;
    const carried = earlier ? carryOver(earlier, ctx, now().toISOString()) : null;

    const llmFactory = opts.llmFactory ?? (await ownedFactory());
    const decision = reuse
      ? (previous as Decision)
      : (carried ??
        (await decide({
          gh,
          repo,
          ctx,
          loaded,
          env: opts.env,
          noLlm: opts.noLlm ?? false,
          ...(withheld ? { modelsWithheld: withheld } : {}),
          ...(board
            ? {
                remoteTriage: () =>
                  triageOnWorker({
                    board,
                    job: makeJob({
                      kind: "triage",
                      repo,
                      pr: ctx.number,
                      headSha: ctx.headSha,
                      policyPath,
                      policyHash: loaded.hash,
                    }),
                    waitMinutes: queue?.wait_minutes ?? 20,
                    now,
                    sleep,
                  }),
              }
            : {}),
          ...(triageInstructions !== undefined ? { triageInstructions } : {}),
          llmFactory,
          ...(opts.decisionClientFactory
            ? { decisionClientFactory: opts.decisionClientFactory }
            : {}),
          now,
          log,
        })));

    const stillLatest = async () =>
      (await gh.getPull(repo, ctx.number)).headSha === ctx.headSha
        ? ("ready" as const)
        : ("superseded" as const);
    const awaitReviewer =
      opts.awaitReviewer ??
      (async (deadline: Date) => {
        const left = deadline.getTime() - now().getTime();
        await sleep(Math.min(Math.max(left, 0), AWAIT_POLL_MS));
        return stillLatest();
      });

    const run: RunContext = {
      gh,
      repo,
      ctx,
      policy: loaded.policy,
      policyPath,
      policyHash: loaded.hash,
      env: opts.env,
      dryRun: opts.dryRun ?? false,
      now,
      debounce:
        opts.debounce ??
        (async (seconds) => {
          // In a GitHub Action: wait, then check whether a newer commit arrived. The
          // workflow's concurrency group also cancels this run when one does.
          await sleep(seconds * 1000);
          return stillLatest();
        }),
      ...(opts.dryRun || opts.existingOnly ? {} : { awaitReviewer }),
      log,
      ...(opts.botLogin ? { botLogin: opts.botLogin } : {}),
      clicks: opts.clicks ?? [],
      buttonsAvailable: opts.buttonsAvailable ?? false,
    };
    const adapters =
      opts.adapters ??
      buildAdapters(loaded.policy, opts.env, llmFactory, log, reviewerInstructions, board);
    // A run without the credentials an LLM reviewer needs does not start it, and does not
    // call it unavailable either: the run with credentials starts it.
    const needsCredentials = opts.existingOnly
      ? new Set(
          Object.entries(loaded.policy.reviewers)
            .filter(([name, cfg]) => MODEL_ADAPTERS.has(cfg.adapter) && !adapters.has(name))
            .map(([name]) => name),
        )
      : undefined;
    const progressed = await progress(decision, run, adapters, needsCredentials);
    // Recomputed on every run, never carried over from an earlier decision.
    const { policyDrift: _stale, ...rest } = progressed;
    const drift =
      opts.policyText === undefined
        ? await newerDefaultBranchPolicy({
            gh,
            repo,
            baseSha: ctx.baseSha,
            policyPath,
            usedHash: loaded.hash,
            env: opts.env,
            log,
          })
        : undefined;
    const updated = { ...rest, policySource, ...(drift ? { policyDrift: drift } : {}) } as Decision;

    if (opts.dryRun) return { decision: updated, reused: reuse };
    const checkRunId = await publish(gh, repo, ctx, updated, {
      ...(existing || placeholderId !== undefined
        ? { existingCheckId: existing?.id ?? (placeholderId as number) }
        : {}),
      policy: loaded.policy,
      ...(opts.botLogin ? { botLogin: opts.botLogin } : {}),
      buttonsAvailable: opts.buttonsAvailable ?? false,
      log,
    });
    return { decision: updated, reused: reuse, checkRunId };
  }
}
