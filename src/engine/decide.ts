import { runCheckers } from "../checkers/index.js";
import { changeSize } from "../core/change-size.js";
import { MODELS_WITHHELD_ERROR, TRIAGE_SKIPPED_ERROR } from "../core/maintainer.js";
import { patchKey } from "../core/patch-key.js";
import { auditLevel, resolveLevel } from "../core/resolve.js";
import { evaluateRules } from "../core/rules.js";
import { planSteps, sampleFor } from "../core/strategy.js";
import type { Decision, ModelsWithheld, PullRequestContext, TriageResult } from "../core/types.js";
import { evaluateHumanWaiver, waiverCandidate } from "../core/waiver.js";
import type { GitHubPort, RepoRef } from "../github/port.js";
import type { LlmClient } from "../llm/client.js";
import { type DecisionClientFactory, GeminiDecisionClient } from "../llm/decision.js";
import { createLlmClient } from "../llm/index.js";
import type { LoadedPolicy } from "../policy/load.js";
import type { DecisionModelConfig, LlmConfig, Policy } from "../policy/schema.js";
import { askDecisionModel, triageWithDecisionModel } from "../triage/decision-model.js";
import { DEFAULT_LEVEL_GUIDE, runTriage, type TriageGuidance } from "../triage/index.js";

/** A triage done elsewhere. Only a successful one proposes a level. */
export type RemoteTriage = Omit<TriageResult, "proposedLevel"> &
  Pick<Partial<TriageResult>, "proposedLevel">;

export function triageGuidance(policy: Policy, instructions?: string): TriageGuidance {
  return {
    ...(policy.triage?.prompt?.levels ? { levels: policy.triage.prompt.levels } : {}),
    requireHuman: policy.triage?.require_human === true,
    instructions: [policy.triage?.prompt?.instructions, instructions].filter((t): t is string =>
      Boolean(t),
    ),
  };
}

export interface DecideOptions {
  gh: GitHubPort;
  repo: RepoRef;
  ctx: PullRequestContext;
  loaded: LoadedPolicy;
  env: Record<string, string | undefined>;
  /** Contents of `triage.prompt.instructions_path`, already loaded. */
  triageInstructions?: string;
  /** Skip the triage LLM call (replay without spending tokens). */
  noLlm?: boolean;
  /** Asks the worker for the triage, with `triage.via: queue`. */
  remoteTriage?: () => Promise<RemoteTriage>;
  /** `model_use` keeps the models from this pull request: triage is not asked. */
  modelsWithheld?: ModelsWithheld;
  llmFactory?: (c: LlmConfig) => LlmClient;
  decisionClientFactory?: DecisionClientFactory;
  now?: () => Date;
  log?: (m: string) => void;
}

export function missQuery(repo: RepoRef, className: string, since: Date): string {
  const day = since.toISOString().slice(0, 10);
  return `repo:${repo.owner}/${repo.repo} is:pr label:review-miss label:"rv:class:${className}" updated:>=${day}`;
}

async function countMisses(
  gh: GitHubPort,
  repo: RepoRef,
  policy: Policy,
  now: Date,
  log: (m: string) => void,
): Promise<Record<string, number>> {
  const dg = policy.downgrade;
  if (!dg) return {};
  const since = new Date(now.getTime() - dg.miss_window_days * 86_400_000);
  const out: Record<string, number> = {};
  for (const c of dg.classes) {
    if (c.stage === "off" || c.stage === "shadow") continue;
    try {
      out[c.name] = await gh.countPulls(missQuery(repo, c.name, since));
    } catch (e) {
      // Fail closed: if misses cannot be counted, treat the class as having one.
      log(`could not count misses for ${c.name}: ${(e as Error).message}`);
      out[c.name] = 1;
    }
  }
  return out;
}

/** Steps 2–5 of the flow (spec §5): rules, triage, checkers, level resolution, plan. */
export async function decide(opts: DecideOptions): Promise<Decision> {
  const { gh, repo, ctx, loaded, env } = opts;
  const { policy, hash } = loaded;
  const now = opts.now ?? (() => new Date());
  const log = opts.log ?? (() => {});

  let rule = evaluateRules(ctx, policy);

  const noLlm = opts.noLlm === true || opts.modelsWithheld !== undefined;
  let client: LlmClient | null = null;
  let clientError: string | null = null;
  const queued = policy.triage?.via === "queue";
  if (policy.triage && !noLlm && !queued) {
    try {
      client = (opts.llmFactory ?? ((c) => createLlmClient(c, env)))(policy.triage);
    } catch (e) {
      clientError = (e as Error).message;
    }
  }
  const maxPatchChars = policy.triage?.max_patch_chars ?? 60_000;
  const guidance = triageGuidance(policy, opts.triageInstructions);
  const { exclude } = policy.model_input;
  const askWorker = async (): Promise<TriageResult> => {
    const r = opts.remoteTriage
      ? await opts.remoteTriage()
      : { ok: false, reasons: [], error: "no AWS credentials for the queue" };
    return { ...r, proposedLevel: r.proposedLevel ?? rule.level };
  };
  const askLlm = async (): Promise<TriageResult> =>
    queued && !noLlm
      ? askWorker()
      : clientError
        ? { ok: false, proposedLevel: rule.level, reasons: [], error: clientError }
        : runTriage(client, ctx, rule, maxPatchChars, guidance, exclude);
  const decisionModel = noLlm ? undefined : policy.triage?.decision_model;
  const connectDecisionModel =
    opts.decisionClientFactory ?? ((c: DecisionModelConfig) => new GeminiDecisionClient(c, env));
  const triage = decisionModel
    ? await triageWithDecisionModel(
        decisionModel.stage,
        () =>
          askDecisionModel(
            () => connectDecisionModel(decisionModel),
            decisionModel,
            ctx,
            rule,
            maxPatchChars,
            guidance,
            exclude,
          ),
        askLlm,
      )
    : await askLlm();
  if (triage.decisionModel?.error) {
    log(`triage decision model failed: ${triage.decisionModel.error}`);
  }
  // The flag is the policy's to grant: without `triage.require_human` a stray answer is dropped.
  if (!policy.triage?.require_human) delete triage.requiresMaintainer;
  if (noLlm && policy.triage) {
    triage.error = opts.modelsWithheld ? MODELS_WITHHELD_ERROR : TRIAGE_SKIPPED_ERROR;
  }

  const checkers = runCheckers(ctx, policy);
  let commits = null;
  if (waiverCandidate(policy, rule)) {
    try {
      commits = await gh.listCommits(repo, ctx.number);
    } catch (e) {
      // Fail closed: without the commits the waiver does not apply.
      log(`could not list commits for waive_human: ${(e as Error).message}`);
    }
  }
  const humanWaiver = evaluateHumanWaiver({ policy, ctx, rule, checkers, commits });
  if (humanWaiver?.applied) rule = { ...rule, requireHuman: false };
  const missCounts = await countMisses(gh, repo, policy, now(), log);
  const resolution = resolveLevel({
    ctx,
    policy,
    policyHash: hash,
    rule,
    triage,
    checkers,
    missCounts,
  });
  const fullName = `${repo.owner}/${repo.repo}`;
  const sampleKey = { repo: fullName, pr: ctx.number };
  const steps = planSteps(policy, resolution.finalLevel, auditLevel(rule, resolution), sampleKey);
  const picked = sampleFor(policy, resolution.finalLevel, sampleKey);
  const sampleReviewers = steps.filter((s) => s.role === "sample").map((s) => s.reviewer);
  const sampled =
    picked && sampleReviewers.length > 0 ? { reviewers: sampleReviewers, rate: picked.rate } : null;
  const at = now().toISOString();
  const size = changeSize(ctx, policy);
  const key = patchKey(ctx.files, ctx.filesTruncated);

  return {
    schema: 1,
    repo: fullName,
    pr: ctx.number,
    headSha: ctx.headSha,
    baseSha: ctx.baseSha,
    policyHash: hash,
    ...(key ? { patchKey: key } : {}),
    mode: policy.mode,
    author: { login: ctx.author.login, association: ctx.author.association },
    rule,
    triage,
    checkers,
    ...(humanWaiver ? { humanWaiver } : {}),
    ...(size ? { size } : {}),
    ...(opts.modelsWithheld ? { modelsWithheld: opts.modelsWithheld } : {}),
    resolution,
    strategyLevel: resolution.finalLevel,
    levelMeaning:
      policy.triage?.prompt?.levels?.[resolution.finalLevel] ??
      DEFAULT_LEVEL_GUIDE[resolution.finalLevel],
    steps,
    ...(sampled ? { sampled } : {}),
    gate: {
      conclusion: "pending",
      enforcedConclusion: "pending",
      reasons: ["not evaluated yet"],
      humanRequired: false,
      humanApproved: false,
    },
    missCandidate: false,
    decidedAt: at,
    updatedAt: at,
  };
}
