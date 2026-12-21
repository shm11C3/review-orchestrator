import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { CodeRabbitReviewer } from "../src/adapters/coderabbit.js";
import { embedDecision } from "../src/core/decision.js";
import { configFromEnv, ConfigError } from "../src/server/config.js";
import { jobFromEvent } from "../src/server/events.js";
import { createWebhookHandler } from "../src/server/handler.js";
import { MemoryQueue } from "../src/server/memory-queue.js";
import { processPullRequest } from "../src/server/process.js";
import { signWebhook, verifyWebhook } from "../src/server/signature.js";
import { applyJob, type Job, mergeAfterRun, type PrState } from "../src/server/types.js";
import { appManifest, envFileFor } from "../src/setup/github-app.js";
import { FakeGitHub, file, REPO } from "./fakes.js";
import { POLICY_YAML } from "./policy-fixture.js";

const ENV = {
  GITHUB_APP_ID: "42",
  GITHUB_APP_SLUG: "my-orchestrator",
  GITHUB_APP_PRIVATE_KEY: "k",
  GITHUB_WEBHOOK_SECRET: "s3cret",
  ALLOWED_REPOS: "acme/app, Other/Repo",
};
const config = configFromEnv(ENV);
const NOW = new Date("2026-11-29T00:00:00Z");

describe("webhook signatures", () => {
  it("accepts GitHub's HMAC and rejects anything else", async () => {
    const sig = await signWebhook("s3cret", '{"a":1}');
    expect(await verifyWebhook("s3cret", '{"a":1}', sig)).toBe(true);
    expect(await verifyWebhook("s3cret", '{"a":2}', sig)).toBe(false);
    expect(await verifyWebhook("other", '{"a":1}', sig)).toBe(false);
    expect(await verifyWebhook("s3cret", '{"a":1}', null)).toBe(false);
    expect(await verifyWebhook("", "", "sha256=")).toBe(false);
  });
});

describe("configFromEnv", () => {
  it("reads and normalises the configuration", () => {
    expect(config).toMatchObject({ appId: 42, allowedRepos: ["acme/app", "other/repo"] });
    expect(configFromEnv({ ...ENV, GITHUB_APP_PRIVATE_KEY: "a\\nb" }).privateKey).toBe("a\nb");
  });
  it("lists what is missing", () => {
    expect(() => configFromEnv({})).toThrow(ConfigError);
  });
});

const base = { installation: { id: 7 }, repository: { full_name: "acme/app" } };
const opts = { appId: 42, now: NOW };

describe("jobFromEvent", () => {
  it("handles pull request and review events", () => {
    expect(
      jobFromEvent(
        "pull_request",
        { ...base, action: "synchronize", pull_request: { number: 5, head: { sha: "h" } } },
        opts,
      ),
    ).toMatchObject({ number: 5, headSha: "h", installationId: 7 });
    expect(
      jobFromEvent(
        "pull_request",
        { ...base, action: "closed", pull_request: { number: 5 } },
        opts,
      ),
    ).toBeNull();
    expect(
      jobFromEvent(
        "pull_request_review",
        { ...base, action: "submitted", pull_request: { number: 5 } },
        opts,
      ),
    ).toMatchObject({ number: 5 });
  });

  it("turns an Approve click on our check into a click, also for fork PRs", () => {
    const decision = { schema: 1, pr: 9 } as never;
    const run = (over: Record<string, unknown>) => ({
      ...base,
      action: "requested_action",
      sender: { login: "boss" },
      requested_action: { identifier: "approve" },
      check_run: {
        name: "review-gate",
        head_sha: "h",
        app: { id: 42 },
        pull_requests: [],
        output: { summary: `x\n${embedDecision(decision)}` },
        ...over,
      },
    });
    expect(jobFromEvent("check_run", run({}), opts)).toMatchObject({
      number: 9,
      click: { by: "boss", headSha: "h" },
    });
    expect(jobFromEvent("check_run", run({ app: { id: 1 } }), opts)).toBeNull();
    expect(jobFromEvent("check_run", run({ name: "ci" }), opts)).toBeNull();
    expect(
      jobFromEvent("check_run", { ...run({}), requested_action: { identifier: "x" } }, opts),
    ).toBeNull();
  });

  it("only wakes up for comments that look like an approval on a PR", () => {
    const comment = (body: string, pull_request: unknown = {}) => ({
      ...base,
      action: "created",
      issue: { number: 3, pull_request },
      comment: { body },
    });
    expect(
      jobFromEvent("issue_comment", comment("/review-orchestrator approve abc1234"), opts),
    ).toMatchObject({ number: 3 });
    expect(jobFromEvent("issue_comment", comment("@coderabbitai approve"), opts)).toMatchObject({
      number: 3,
    });
    expect(jobFromEvent("issue_comment", comment("nice"), opts)).toBeNull();
    expect(jobFromEvent("issue_comment", comment("@coderabbitai review"), opts)).toBeNull();
    expect(
      jobFromEvent("issue_comment", comment("/review-orchestrator approve x", null), opts),
    ).toBeNull();
    expect(jobFromEvent("push", base, opts)).toBeNull();
  });
});

describe("createWebhookHandler", () => {
  const jobs: Job[] = [];
  const handle = createWebhookHandler({
    config,
    queue: { enqueue: async (j) => void jobs.push(j) },
    now: () => NOW,
  });
  const post = async (event: string, payload: unknown, sign = true) => {
    const body = JSON.stringify(payload);
    return handle(
      new Request("http://x/webhook", {
        method: "POST",
        body,
        headers: {
          "x-github-event": event,
          ...(sign ? { "x-hub-signature-256": await signWebhook("s3cret", body) } : {}),
        },
      }),
    );
  };

  it("serves a health check and rejects unsigned webhooks", async () => {
    expect((await handle(new Request("http://x/healthz"))).status).toBe(200);
    expect((await post("ping", {}, false)).status).toBe(401);
    expect((await post("ping", {})).status).toBe(200);
  });

  it("queues allowed repositories only", async () => {
    const pr = { action: "opened", pull_request: { number: 1, head: { sha: "h" } } };
    expect((await post("pull_request", { ...base, ...pr })).status).toBe(202);
    await post("pull_request", { ...base, repository: { full_name: "evil/repo" }, ...pr });
    expect(jobs.map((j) => `${j.repo.owner}/${j.repo.repo}`)).toEqual(["acme/app"]);
  });
});

describe("per-PR state", () => {
  const job: Job = { repo: REPO, installationId: 1, number: 1, headSha: "h1", reason: "t" };

  it("resets the debounce clock and old clicks when the head moves", () => {
    let s: PrState = applyJob({ clicks: [] }, job, NOW);
    s = applyJob(
      s,
      { ...job, headSha: undefined, click: { by: "b", headSha: "h1", at: "1" } },
      NOW,
    );
    expect(s).toMatchObject({ headSha: "h1", headSeenAt: NOW.toISOString(), version: 2 });
    s = applyJob(s, { ...job, headSha: "h2" }, new Date("2026-11-29T00:01:00Z"));
    expect(s).toMatchObject({ headSha: "h2", headSeenAt: "2026-11-29T00:01:00.000Z", clicks: [] });
  });

  it("keeps clicks that arrived while a run was going on", () => {
    const c1 = { by: "b", headSha: "h", at: "1" };
    const c2 = { by: "b", headSha: "h", at: "2" };
    const before: PrState = { clicks: [c1], version: 1 };
    const after: PrState = { clicks: [] };
    const latest: PrState = { clicks: [c1, c2], version: 2 };
    expect(mergeAfterRun(before, after, latest)).toMatchObject({
      state: { clicks: [c2] },
      newWork: true,
    });
  });
});

describe("MemoryQueue", () => {
  it("runs one job at a time per PR and re-runs when scheduled", async () => {
    let running = 0;
    let maxRunning = 0;
    let runs = 0;
    const queue = new MemoryQueue(async (state, schedule) => {
      running++;
      maxRunning = Math.max(maxRunning, running);
      runs++;
      await new Promise((r) => setTimeout(r, 5));
      if (runs === 1) await schedule(new Date(Date.now() + 10));
      running--;
      return state;
    });
    const job: Job = { repo: REPO, installationId: 1, number: 1, reason: "t" };
    await queue.enqueue(job);
    await queue.enqueue(job);
    await queue.idle();
    await new Promise((r) => setTimeout(r, 40));
    await queue.idle();
    expect(maxRunning).toBe(1);
    expect(runs).toBe(3);
    queue.stop();
  });
});

function setup(policyExtra = "") {
  const gh = new FakeGitHub();
  gh.botLogin = "my-orchestrator[bot]";
  gh.files.set("base:.review-policy.yaml", `${POLICY_YAML}${policyExtra}`);
  return gh;
}

describe("processPullRequest", () => {
  const scheduled: Date[] = [];
  const deps = (gh: FakeGitHub, now: Date) => ({
    config,
    portFor: async () => gh,
    schedule: async (at: Date) => void scheduled.push(at),
    now: () => now,
  });

  it("debounces CodeRabbit by scheduling instead of sleeping", async () => {
    const gh = setup();
    const pr = gh.addPr(7, [file("apps/api/src/server.ts")], { headSha: "h7" });
    const state = applyJob(
      { clicks: [] },
      { repo: REPO, installationId: 1, number: 7, headSha: "h7", reason: "t" },
      NOW,
    );
    // The fixture debounce is 0; use the real default (180 s) for this test.
    gh.files.set(
      "base:.review-policy.yaml",
      POLICY_YAML.replace("debounce_seconds: 0", "debounce_seconds: 180"),
    );
    await processPullRequest(state, deps(gh, new Date(NOW.getTime() + 60_000)));
    expect(scheduled.at(-1)?.toISOString()).toBe("2026-11-29T00:03:00.000Z");
    expect(pr.comments.some((c) => c.body.startsWith("@coderabbitai review"))).toBe(false);
    await processPullRequest(state, deps(gh, new Date(NOW.getTime() + 181_000)));
    expect(pr.comments.filter((c) => c.body.startsWith("@coderabbitai review"))).toHaveLength(1);
    expect(CodeRabbitReviewer).toBeDefined();
  });

  it("shows the Approve button, accepts a click, and approves as the App", async () => {
    const gh = setup("\napproval:\n  bot: when_gate_passes\n  human: [review, button]\n");
    const pr = gh.addPr(8, [file(".github/workflows/ci.yml")], {
      headSha: "h8",
      authorLogin: "boss",
    });
    pr.reviews.push({
      id: 1,
      userLogin: "coderabbitai[bot]",
      state: "COMMENTED",
      commitId: "h8",
      submittedAt: "t",
    });
    let state = applyJob(
      { clicks: [] },
      { repo: REPO, installationId: 1, number: 8, headSha: "h8", reason: "t" },
      NOW,
    );
    await processPullRequest(state, deps(gh, NOW));
    // GitHub shows the button only on a completed check run, so this one stays completed;
    // the commit status still says the gate waits.
    expect(gh.checkRuns[0]).toMatchObject({
      status: "completed",
      conclusion: "action_required",
      actions: [{ identifier: "approve" }],
    });
    expect(gh.statusOf("h8", "review-gate")?.state).toBe("pending");
    expect(gh.checkRuns[0]?.summary).toContain("use the Approve button");

    state = applyJob(
      state,
      {
        repo: REPO,
        installationId: 1,
        number: 8,
        click: { by: "boss", headSha: "h8", at: "t" },
        reason: "t",
      },
      NOW,
    );
    const after = await processPullRequest(state, deps(gh, NOW));
    expect(after.clicks).toEqual([]);
    expect(gh.checkRuns[0]).toMatchObject({ conclusion: "success", actions: [] });
    expect(gh.createdReviews).toHaveLength(1);
    expect(gh.createdReviews[0]?.body).toContain("@boss (button)");

    // The approval is remembered in the check run: a later event without clicks keeps it.
    await processPullRequest(after, deps(gh, NOW));
    expect(gh.checkRuns[0]).toMatchObject({ conclusion: "success" });
  });
});

describe("App manifest and credentials", () => {
  it("asks for exactly the permissions and events the server needs", () => {
    expect(appManifest({ name: "x", webhookUrl: "https://h/webhook" })).toMatchObject({
      public: false,
      hook_attributes: { url: "https://h/webhook", active: true },
      default_permissions: {
        checks: "write",
        statuses: "write",
        pull_requests: "write",
        issues: "write",
        contents: "read",
      },
      default_events: ["pull_request", "pull_request_review", "check_run", "issue_comment"],
    });
  });

  it("stores the key as single-line PKCS#8 for every runtime", () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pkcs1 = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
    const env = envFileFor({ id: 1, slug: "s", html_url: "u", pem: pkcs1, webhook_secret: "w" });
    const line = env.split("\n").find((l) => l.startsWith("GITHUB_APP_PRIVATE_KEY=")) ?? "";
    expect(line).toContain("BEGIN PRIVATE KEY");
    expect(line).not.toContain("BEGIN RSA PRIVATE KEY");
    expect(
      configFromEnv({
        ...ENV,
        GITHUB_APP_PRIVATE_KEY: line.split("=").slice(1).join("=").replace(/^"|"$/g, ""),
      }).privateKey,
    ).toContain("\n");
  });
});
