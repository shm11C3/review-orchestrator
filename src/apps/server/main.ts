import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { configFromEnv } from "../../server/config.js";
import { installationPorts } from "../../server/github-app.js";
import { createWebhookHandler } from "../../server/handler.js";
import { MemoryQueue } from "../../server/memory-queue.js";
import { processPullRequest } from "../../server/process.js";

/** Largest webhook body accepted; GitHub caps payloads at 25 MB. */
const MAX_BODY = 25 * 1024 * 1024;

async function toRequest(req: IncomingMessage): Promise<Request> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new Error("request body too large");
    chunks.push(chunk as Buffer);
  }
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (typeof v === "string") headers.set(k, v);
    else if (Array.isArray(v)) headers.set(k, v.join(", "));
  }
  const body = chunks.length ? Buffer.concat(chunks) : undefined;
  return new Request(`http://localhost${req.url ?? "/"}`, {
    method: req.method ?? "GET",
    headers,
    ...(body && req.method !== "GET" && req.method !== "HEAD" ? { body } : {}),
  });
}

async function send(res: ServerResponse, response: Response): Promise<void> {
  res.statusCode = response.status;
  response.headers.forEach((v, k) => {
    res.setHeader(k, v);
  });
  res.end(Buffer.from(await response.arrayBuffer()));
}

const log = (m: string) => console.log(`[review-orchestrator] ${m}`);
const config = configFromEnv(process.env);
const portFor = installationPorts(config);
const queue = new MemoryQueue(
  (state, schedule) => processPullRequest(state, { config, portFor, schedule, log }),
  { log },
);
const handle = createWebhookHandler({ config, queue, log });

const server = createServer((req, res) => {
  toRequest(req)
    .then(handle)
    .then((response) => send(res, response))
    .catch((e: unknown) => {
      log(`request failed: ${(e as Error).message}`);
      res.statusCode = 500;
      res.end();
    });
});

const port = Number(process.env.PORT ?? 3000);
server.listen(port, () => log(`listening on :${port} for ${config.allowedRepos.join(", ")}`));

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    log(`${signal}: finishing queued runs`);
    queue.stop();
    server.close();
    void queue.idle().then(() => process.exit(0));
  });
}
