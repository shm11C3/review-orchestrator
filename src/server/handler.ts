import { type ServerConfig, isAllowed } from "./config.js";
import { jobFromEvent } from "./events.js";
import { verifyWebhook } from "./signature.js";
import type { PullRequestQueue } from "./types.js";

const json = (status: number, body: Record<string, unknown>) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

/**
 * The HTTP surface of the App server, written against standard Request/Response so that
 * every runtime serves the same handler. The webhook only enqueues; work happens in the
 * runtime's queue, so GitHub gets a fast reply.
 */
export function createWebhookHandler(opts: {
  config: ServerConfig;
  queue: PullRequestQueue;
  now?: () => Date;
  log?: (m: string) => void;
}): (request: Request) => Promise<Response> {
  const now = opts.now ?? (() => new Date());
  const log = opts.log ?? (() => {});
  return async (request) => {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/healthz") return json(200, { ok: true });
    if (url.pathname !== "/webhook") return json(404, { error: "not found" });
    if (request.method !== "POST") return json(405, { error: "method not allowed" });

    const body = await request.text();
    const ok = await verifyWebhook(
      opts.config.webhookSecret,
      body,
      request.headers.get("x-hub-signature-256"),
    );
    if (!ok) return json(401, { error: "invalid signature" });

    const event = request.headers.get("x-github-event") ?? "";
    if (event === "ping") return json(200, { ok: true, event });
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(body) as Record<string, unknown>;
    } catch {
      return json(400, { error: "invalid JSON" });
    }

    const job = jobFromEvent(event, payload, { appId: opts.config.appId, now: now() });
    if (!job) return json(202, { ignored: `${event} event needs no work` });
    if (!isAllowed(opts.config, job.repo.owner, job.repo.repo)) {
      log(`ignored ${job.repo.owner}/${job.repo.repo}: not in ALLOWED_REPOS`);
      return json(202, { ignored: "repository not allowed" });
    }
    await opts.queue.enqueue(job);
    return json(202, { queued: `${job.repo.owner}/${job.repo.repo}#${job.number}` });
  };
}
