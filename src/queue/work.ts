import { buildAdapters } from "../adapters/index.js";
import { toJobResult } from "../adapters/queued.js";
import { SelfReviewer } from "../adapters/self.js";
import type { RunContext } from "../adapters/types.js";
import { evaluateRules } from "../core/rules.js";
import { UsageCollector } from "../core/usage.js";
import { triageGuidance } from "../engine/decide.js";
import { modelsWithheld } from "../engine/model-access.js";
import { withInstructionFiles } from "../engine/pull-policy.js";
import { collectContext } from "../github/context.js";
import type { GitHubPort } from "../github/port.js";
import { type LlmClient, LlmError } from "../llm/client.js";
import { NotOwnWork, OwnWork } from "../llm/own-work.js";
import type { LlmConfig } from "../policy/schema.js";
import { runTriage } from "../triage/index.js";
import type { Job, JobResult } from "./job.js";

/** The job cannot be done, now or later. */
export class JobRejected extends Error {}
/** The model cannot be used for now: the plan's limit is used up, or nobody is signed in. */
export class ModelPaused extends Error {}

/** Not any "limit": a prompt that is too long will not get shorter by waiting. */
const PAUSED =
  /(?:usage|session|weekly|rate|hour|plan) limit|hit your [\w ]*limit|limit reached|(?:signed|logged) in|\blog ?in\b|authenticat|oauth/i;

export interface WorkDeps {
  /** Only read from. */
  gh: GitHubPort;
  env: Record<string, string | undefined>;
  /** Repositories this worker works for, as "owner/name". */
  repos: readonly string[];
  /** `own`: the proof that `claude-code` needs. */
  llm: (config: LlmConfig, own?: OwnWork) => LlmClient;
  log: (m: string) => void;
}

/**
 * Port that only reads: the worker holds no credential that could write, and this makes a
 * mistake visible as an error instead of a refused request.
 */
function readOnly(gh: GitHubPort): GitHubPort {
  return new Proxy(gh, {
    get(target, name) {
      const value = Reflect.get(target, name, target) as unknown;
      if (typeof value !== "function") return value;
      if (/^(get|list|find|count|compare|search|download)/.test(String(name))) {
        return value.bind(target) as unknown;
      }
      return () => Promise.reject(new Error(`the worker does not write: ${String(name)}`));
    },
  });
}

/** Does one job. The answer is what the run that asked will check and post. */
export async function work(job: Job, deps: WorkDeps): Promise<JobResult> {
  const name = `${job.repo.owner}/${job.repo.repo}`;
  if (!deps.repos.some((r) => r.toLowerCase() === name.toLowerCase())) {
    throw new JobRejected(`${name} is not a repository of this worker`);
  }
  const gh = readOnly(deps.gh);
  const { ctx } = await collectContext(gh, job.repo, job.pr);
  if (ctx.headSha !== job.headSha) throw new JobRejected("a newer commit arrived");

  const text = await gh.getFileText(job.repo, job.policyPath, ctx.baseSha);
  if (text === null) throw new JobRejected(`no ${job.policyPath} on the base branch`);
  const { loaded, triageInstructions, reviewerInstructions } = await withInstructionFiles({
    gh,
    repo: job.repo,
    baseSha: ctx.baseSha,
    text,
    env: deps.env,
  });
  if (loaded.hash !== job.policyHash) throw new JobRejected("the policy changed");
  const { policy } = loaded;
  // Checked where the job was made, and again here, where the owner's plan is used.
  if (await modelsWithheld(gh, job.repo, ctx, policy, deps.log)) {
    throw new JobRejected("model_use does not cover this pull request");
  }

  const asked = job.kind === "triage" ? policy.triage : policy.reviewers[job.reviewer];
  const own = asked?.adapter === "claude-code" ? await proof() : undefined;

  // A model that fails says so only in its error, and the callers turn that into a result.
  let paused: string | undefined;
  const watch = async <T>(call: Promise<T>): Promise<T> => {
    try {
      return await call;
    } catch (e) {
      if (e instanceof LlmError && e.kind === "unavailable" && PAUSED.test(e.message)) {
        paused = e.message;
      }
      throw e;
    }
  };
  const watched = (config: LlmConfig): LlmClient => {
    const client = deps.llm(config, own);
    const withTools = client.generateJsonWithTools?.bind(client);
    return {
      id: client.id,
      model: client.model,
      ...(client.assertMayWorkOn ? { assertMayWorkOn: client.assertMayWorkOn.bind(client) } : {}),
      generateJson: (req) => watch(client.generateJson(req)),
      ...(withTools
        ? {
            generateJsonWithTools: (req, tools, handlers, budget) =>
              watch(withTools(req, tools, handlers, budget)),
          }
        : {}),
    };
  };
  try {
    return await (job.kind === "triage" ? triage() : review(job.reviewer, job.botLogin));
  } catch (e) {
    throw paused ? new ModelPaused(paused) : e;
  }

  async function proof(): Promise<OwnWork> {
    try {
      return await OwnWork.verify(gh, { repo: job.repo, number: job.pr, headSha: job.headSha });
    } catch (e) {
      throw e instanceof NotOwnWork ? new JobRejected(e.message) : e;
    }
  }

  async function triage(): Promise<JobResult> {
    const config = policy.triage;
    if (config?.via !== "queue") throw new JobRejected("the policy does not queue triage");
    const r = await runTriage(
      watched(config),
      ctx,
      evaluateRules(ctx, policy),
      config.max_patch_chars,
      triageGuidance(policy, triageInstructions),
      policy.model_input.exclude,
    );
    if (!r.ok) throw new Error(r.error ?? "triage failed");
    const { ok: _ok, error: _error, decisionModel: _decision, ...result } = r;
    return result;
  }

  async function review(reviewer: string, botLogin: string | undefined): Promise<JobResult> {
    const config = policy.reviewers[reviewer];
    if (!config || !("via" in config) || config.via !== "queue") {
      throw new JobRejected(`the policy does not queue reviewer ${reviewer}`);
    }
    const { via: _via, ...here } = config;
    const adapter = buildAdapters(
      { ...policy, reviewers: { [reviewer]: here } },
      deps.env,
      watched,
      deps.log,
      reviewerInstructions,
    ).get(reviewer);
    if (!(adapter instanceof SelfReviewer)) throw new Error(`could not set up ${reviewer}`);
    const run: RunContext = {
      gh,
      repo: job.repo,
      ctx,
      policy,
      env: deps.env,
      dryRun: true,
      now: () => new Date(),
      debounce: async () => "ready",
      log: deps.log,
      ...(botLogin ? { botLogin } : {}),
    };
    if (ctx.files.length > 0 && adapter.withheldPaths(run).length === ctx.files.length) {
      throw new JobRejected("all changed files are withheld from model input");
    }
    const usage = new UsageCollector();
    const analysis = await adapter.analyze(run, usage);
    return toJobResult(analysis, usage.total());
  }
}
