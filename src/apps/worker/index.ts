import { DurableObject, type DurableObjectNamespace } from "cloudflare:workers";
import { configFromEnv } from "../../server/config.js";
import { installationPorts } from "../../server/github-app.js";
import { createWebhookHandler } from "../../server/handler.js";
import { processPullRequest } from "../../server/process.js";
import { applyJob, type Job, mergeAfterRun, type PrState, prKey } from "../../server/types.js";

/**
 * Cloudflare Workers runtime for the self-hosted App server (spec §18.4). One Durable
 * Object per pull request: the webhook only stores the job and sets an alarm, and all
 * work runs in alarm(), which never runs twice at once for the same object.
 */
export interface Env {
  PULL_REQUESTS: DurableObjectNamespace<PullRequestObject>;
  [key: string]: unknown;
}

/** Strings only: secrets and vars, without bindings. */
function stringEnv(env: Env): Record<string, string | undefined> {
  return Object.fromEntries(
    Object.entries(env).filter((e): e is [string, string] => typeof e[1] === "string"),
  );
}

const log = (m: string) => console.log(`[review-orchestrator] ${m}`);

export class PullRequestObject extends DurableObject<Env> {
  async enqueue(job: Job): Promise<void> {
    const state = (await this.ctx.storage.get<PrState>("state")) ?? { clicks: [] };
    await this.ctx.storage.put("state", applyJob(state, job, new Date()));
    await this.ctx.storage.setAlarm(Date.now());
  }

  async alarm(): Promise<void> {
    const before = await this.ctx.storage.get<PrState>("state");
    if (!before) return;
    const config = configFromEnv(stringEnv(this.env));
    let scheduled: number | null = null;
    // A throw here lets Cloudflare retry the alarm with backoff; runs are idempotent.
    const after = await processPullRequest(before, {
      config,
      portFor: installationPorts(config),
      schedule: async (at) => {
        scheduled = at.getTime();
      },
      log,
    });
    const latest = (await this.ctx.storage.get<PrState>("state")) ?? before;
    const merged = mergeAfterRun(before, after, latest);
    await this.ctx.storage.put("state", merged.state);
    // New work arrived during the run: its enqueue already asked for an immediate alarm.
    if (!merged.newWork && scheduled !== null) await this.ctx.storage.setAlarm(scheduled);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const config = configFromEnv(stringEnv(env));
    const handle = createWebhookHandler({
      config,
      queue: {
        enqueue: (job) => env.PULL_REQUESTS.getByName(prKey(job.repo, job.number)).enqueue(job),
      },
      log,
    });
    return handle(request);
  },
};
