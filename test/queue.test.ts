import { describe, expect, it } from "vitest";
import type { Decision } from "../src/core/types.js";
import { handlePullRequest } from "../src/engine/handle.js";
import { LlmError } from "../src/llm/client.js";
import { loadPolicy } from "../src/policy/load.js";
import { collectResults } from "../src/queue/collect.js";
import type { Job } from "../src/queue/job.js";
import { JobRejected, ModelPaused, work } from "../src/queue/work.js";
import { runWorker } from "../src/queue/worker.js";
import { FakeGitHub, FakeLlm, file, REPO } from "./fakes.js";
import { MemoryQueue } from "./memory-queue.js";

const HEAD = "a".repeat(40);
const YAML = `
version: 1
mode: enforce
default_level: L2
rules:
  - { name: docs, paths: ["docs/**"], level: L0 }
strategies:
  L0: { type: skip }
  L1: { type: skip }
  L2: { type: review, reviewers: [claude] }
  L3: { type: review, reviewers: [claude] }
  L4: { type: review, reviewers: [claude] }
triage: { adapter: claude-code, model: small, via: queue }
model_use: { authors: [alice] }
queue: { adapter: sqs, region: r, queue_url: "https://q", table: t }
reviewers:
  claude: { adapter: claude-code, model: big, via: queue }
  humans: { adapter: human, maintainers: ["@boss"] }
`;
const APPROVED = { summary: "fine", verdict: "approve", verdict_reason: "ok", findings: [] };
const levelled = (proposed_level: string) => ({
  proposed_level,
  reasons: ["because"],
  confidence: 0.9,
  requires_maintainer: false,
});

function setup({ path = "src/a.ts", yaml = YAML } = {}) {
  const gh = new FakeGitHub();
  gh.files.set("base:.review-policy.yaml", yaml);
  const pr = gh.addPr(1, [file(path)], { headSha: HEAD });
  gh.commits.set(1, [{ sha: HEAD, authorLogin: "alice", verified: true, message: "" }]);
  const queue = new MemoryQueue();
  const llm = new FakeLlm({ triage: levelled("L2"), review: APPROVED });
  const deps = { gh, env: {}, repos: ["acme/app"], llm: () => llm, log: () => {} };
  /** The worker's turn: everything in the queue, then stop. */
  const workOff = async () => {
    const stop = new AbortController();
    queue.onIdle = () => stop.abort();
    await runWorker({
      queue,
      work: (job) => work(job, deps),
      signal: stop.signal,
      log: () => {},
      sleep: async () => {},
    });
  };
  /** A run of the action. While it waits, `onWait` happens. */
  const run = async (onWait?: () => Promise<void>): Promise<Decision> => {
    const r = await handlePullRequest({
      gh,
      repo: REPO,
      number: 1,
      env: {},
      board: queue,
      sleep: async () => onWait?.(),
    });
    return r.decision;
  };
  /** The worker is on; it does the jobs whenever a run waits for it. */
  const alive = () => {
    queue.status = { seenAt: new Date() };
  };
  const runWithWorker = () => {
    alive();
    return run(async () => {
      await workOff();
      alive();
    });
  };
  const approve = () =>
    pr.reviews.push({
      id: 900,
      userLogin: "boss",
      state: "APPROVED",
      commitId: HEAD,
      submittedAt: new Date().toISOString(),
    });
  const ours = () => pr.reviews.filter((r) => r.id !== 900);
  return { gh, pr, queue, llm, deps, run, runWithWorker, workOff, approve, ours, alive };
}

const refuse = () => Promise.reject(new Error("502"));

describe("reviews through the queue", () => {
  // Protects: with the worker on, one run judges the level, gets the review and posts it, and
  // no model is called by the run itself.
  it("waits for the worker, posts its review and passes the gate", async () => {
    const t = setup();
    const d = await t.runWithWorker();
    expect(d.triage).toMatchObject({ ok: true, proposedLevel: "L2", reasons: ["because"] });
    expect(d.steps[0]).toMatchObject({ reviewer: "claude", state: "completed" });
    expect(d.gate.conclusion).toBe("success");
    expect(t.ours()).toHaveLength(1);
    expect(t.llm.calls).toHaveLength(2);
  });

  // Protects: with the machine off the run ends at once, nothing passes unread, and the
  // maintainer can still let an urgent change through.
  it("does not wait for a worker that is off, and an approval clears the gate", async () => {
    const t = setup();
    const d = await t.run(async () => {
      throw new Error("waited");
    });
    expect(d.triage).toMatchObject({ ok: false, error: "queued, but the worker is not running" });
    expect(d.steps[0]).toMatchObject({ state: "triggered" });
    expect(d.gate).toMatchObject({ conclusion: "action_required", awaitingMaintainer: true });
    expect(t.pr.comments.at(-1)?.body).toContain("waits for the worker");
    t.approve();
    expect((await t.run()).gate.conclusion).toBe("success");
  });

  // Protects: what the worker does after it came back reaches the pull request, once.
  it("collects late results in a scheduled run", async () => {
    const t = setup();
    await t.run();
    await t.workOff();
    const collect = () =>
      collectResults({
        board: t.queue,
        gh: t.gh,
        repo: REPO,
        handle: async () => {
          const d = await t.run();
          expect(d.gate.conclusion).toBe("success");
          return d;
        },
        log: (m) => {
          throw new Error(m);
        },
      });
    expect(await collect()).toEqual({ handled: [1], failed: [] });
    expect(t.ours()).toHaveLength(1);
    expect((await collect()).handled).toEqual([]);
    expect(t.ours()).toHaveLength(1);
  });

  // Protects: a review that GitHub refused, or that a stopped run had claimed, is not lost.
  it("collects a result again until it is posted", async () => {
    const t = setup();
    await t.run();
    await t.workOff();
    const { createReview, createIssueComment } = t.gh;
    Object.assign(t.gh, { createReview: refuse, createIssueComment: refuse });
    const logs: string[] = [];
    const collect = () =>
      collectResults({
        board: t.queue,
        gh: t.gh,
        repo: REPO,
        handle: () => t.run(),
        log: (m) => logs.push(m),
      });
    expect((await collect()).handled).toEqual([1]);
    expect(logs.join()).toContain("not posted yet");
    Object.assign(t.gh, { createReview, createIssueComment });
    // The claim of the run that failed still holds.
    expect((await collect()).handled).toEqual([1]);
    expect(t.ours()).toHaveLength(0);
    for (const r of t.queue.records.values()) delete r.claimed;
    expect((await collect()).handled).toEqual([1]);
    expect(t.ours()).toHaveLength(1);
    expect((await collect()).handled).toEqual([]);
  });

  // Protects: a worker that was taken over cannot pass the gate by claiming that its review
  // was posted.
  it("does not believe a job record that says it was posted", async () => {
    const t = setup();
    await t.run();
    const review = [...t.queue.records.values()].find((r) => r.job.kind === "review");
    Object.assign(review ?? {}, { posted: { state: "completed", verdict: "approve" } });
    const d = await t.run();
    expect(d.steps[0]).toMatchObject({ state: "triggered" });
    expect(d.gate.conclusion).toBe("action_required");
  });

  // Protects: a triage that came late still raises the level of a change that has no review.
  it("applies a late triage to a level without a reviewer", async () => {
    const t = setup({ path: "docs/a.md" });
    expect((await t.run()).gate.conclusion).toBe("action_required");
    await t.workOff();
    const d = await t.runWithWorker();
    expect(d.strategyLevel).toBe("L2");
    expect(d.steps[0]).toMatchObject({ state: "completed" });
  });

  // Protects: a worker that was taken over cannot make the run post something of another
  // shape, or reply in a thread that is not the reviewer's.
  it("does not take a result of the wrong form", async () => {
    const t = setup();
    await t.run();
    const review = [...t.queue.records.values()].find((r) => r.job.kind === "review");
    Object.assign(review ?? {}, { state: "done", result: { verdict: "approve" } });
    const d = await t.run();
    expect(d.steps[0]).toMatchObject({ state: "unavailable" });
    expect(d.gate.conclusion).toBe("action_required");
    expect(t.ours()).toHaveLength(0);
  });

  it("ignores a thread id the reviewer does not own", async () => {
    const t = setup();
    await t.run();
    const review = [...t.queue.records.values()].find((r) => r.job.kind === "review");
    const finding = { path: "src/a.ts", severity: "low", title: "t", body: "b" };
    Object.assign(review ?? {}, {
      state: "done",
      result: {
        summary: "s",
        findings: [{ finding, continues: 4242 }],
        verdict: "approve",
        reason: "r",
        notes: [],
      },
    });
    expect((await t.run()).steps[0]).toMatchObject({ state: "completed", findingsCount: 1 });
    expect(t.ours()[0]?.body).toContain("src/a.ts");
  });
});

const jobOf = async (t: ReturnType<typeof setup>, kind: Job["kind"]): Promise<Job> => {
  await t.run();
  const r = [...t.queue.records.values()].find((x) => x.job.kind === kind);
  if (!r) throw new Error("no job");
  return r.job;
};

describe("work", () => {
  // Protects: the owner's plan. The worker does not rely on the check of the run that asked.
  it("rejects what it must not work on, before it calls a model", async () => {
    const t = setup();
    const job = await jobOf(t, "review");
    await expect(work(job, { ...t.deps, repos: ["acme/other"] })).rejects.toThrow(JobRejected);
    await expect(work({ ...job, policyHash: "sha256:x" }, t.deps)).rejects.toThrow(/policy/);
    t.gh.commits.set(1, [{ sha: HEAD, authorLogin: "mallory", verified: true, message: "" }]);
    await expect(work(job, t.deps)).rejects.toThrow(/model_use/);
    t.pr.pull.headSha = "b".repeat(40);
    await expect(work(job, t.deps)).rejects.toThrow(/newer commit/);
    expect(t.llm.calls).toHaveLength(0);
  });

  // Protects: the policy cannot let someone else in. `model_use` decides who is asked for; the
  // worker proves whose the pull request is, whatever the policy lists.
  it("rejects a pull request that the policy lists but the plan's owner did not write", async () => {
    const t = setup();
    const job = await jobOf(t, "review");
    t.gh.viewer = { login: "bob", type: "User" };
    await expect(work(job, t.deps)).rejects.toThrow(/its owner's own pull requests/);
    await expect(work(job, t.deps)).rejects.toThrow(JobRejected);
    expect(t.llm.calls).toHaveLength(0);
  });

  // Protects: only a personal plan is tied to a person; a local model is not.
  it("needs no proof for a model that is not claude-code", async () => {
    const local =
      '{ adapter: openai-compatible, base_url: "http://l/v1", model: big, api_key_secret: K, via: queue }';
    const t = setup({
      yaml: YAML.replace("{ adapter: claude-code, model: big, via: queue }", local),
    });
    const job = await jobOf(t, "review");
    t.gh.viewer = null;
    await expect(work(job, t.deps)).resolves.toMatchObject({ verdict: "approve" });
  });

  // Protects: a used-up plan pauses the worker; it is not a verdict and not a failure.
  it("tells a used-up plan and a stopped model server from other failures", async () => {
    const t = setup();
    const job = await jobOf(t, "review");
    const failing = (message: string) => ({
      ...t.deps,
      llm: () => new FakeLlm({ review: new LlmError(message, "unavailable") }),
    });
    await expect(
      work(job, failing("Claude Code failed: You've hit your limit · resets 3pm")),
    ).rejects.toThrow(ModelPaused);
    await expect(
      work(job, failing("request failed: connect ECONNREFUSED 127.0.0.1:8080")),
    ).rejects.toThrow(ModelPaused);
    const other = work(job, failing("Claude Code exited with 1: crashed"));
    await expect(other).rejects.toThrow(/crashed/);
    await expect(other).rejects.not.toThrow(ModelPaused);
  });
});

const start = async (outcomes: (Error | null)[]) => {
  const t = setup();
  await t.run();
  // Only the review job, to keep the order simple.
  t.queue.messages = t.queue.messages.filter((m) => m.body.includes('"review"'));
  const stop = new AbortController();
  t.queue.onIdle = () => stop.abort();
  let calls = 0;
  const slept: number[] = [];
  await runWorker({
    queue: t.queue,
    work: async () => {
      const e = outcomes[calls++];
      if (e) throw e;
      return { summary: "", findings: [], verdict: "approve", reason: "", notes: [] };
    },
    signal: stop.signal,
    log: () => {},
    sleep: async (ms) => void slept.push(ms),
  });
  const record = [...t.queue.records.values()].find((r) => r.job.kind === "review");
  return { queue: t.queue, record, calls, slept };
};

describe("runWorker", () => {
  it("tries a failing job three times, then records why", async () => {
    const boom = new Error("boom");
    const r = await start([boom, boom, boom, null]);
    expect(r.calls).toBe(3);
    expect(r.record).toMatchObject({ state: "failed", error: "boom" });
  });

  it("does not try a rejected job again", async () => {
    const r = await start([new JobRejected("no"), null]);
    expect(r.calls).toBe(1);
    expect(r.record).toMatchObject({ state: "failed", error: "no" });
  });

  // Protects: however long the plan is used up, the job is kept and done afterwards.
  it("pauses and keeps the job while the model cannot be used", async () => {
    const limit = new ModelPaused("limit");
    const r = await start([limit, limit, limit, limit, null]);
    expect(r.calls).toBe(5);
    expect(r.record?.state).toBe("done");
    expect(r.slept).toHaveLength(4);
    expect(r.queue.beats).toContain("limit");
  });

  it("drops a message that is not a job", async () => {
    const queue = new MemoryQueue();
    queue.messages.push({ body: "hello", receipt: "r" });
    const stop = new AbortController();
    queue.onIdle = () => stop.abort();
    let called = false;
    await runWorker({
      queue,
      work: async () => {
        called = true;
        throw new Error("not reached");
      },
      signal: stop.signal,
      log: () => {},
      sleep: async () => {},
    });
    expect(called).toBe(false);
  });
});

describe("claude-code without the queue", () => {
  // Protects: a run on one's own machine keeps the contract, and nothing passes unread.
  it("is not used for someone else's pull request, which waits for a maintainer", async () => {
    const yaml = YAML.replaceAll(", via: queue", "").replace(/^(model_use|queue):.*$/gm, "");
    const t = setup({ yaml });
    t.gh.viewer = { login: "bob", type: "User" };
    const d = await t.run();
    expect(d.triage.ok).toBe(false);
    expect(d.steps[0]).toMatchObject({ reviewer: "claude", state: "unavailable" });
    expect(d.gate).toMatchObject({ conclusion: "action_required", awaitingMaintainer: true });
  });
});

describe("the policy", () => {
  // Protects: a personal plan is never put to work for everyone by leaving out a setting.
  it("requires model_use for any model through the queue", () => {
    const open = YAML.replace(/^model_use.*$/m, "");
    expect(() => loadPolicy(open, {})).toThrow(/model_use: required/);
    const other = open.replaceAll("adapter: claude-code", "adapter: anthropic");
    expect(() => loadPolicy(other, {})).toThrow(/model_use: required/);
  });
  it("requires the queue that `via: queue` needs", () => {
    expect(() => loadPolicy(YAML.replace(/^queue:.*$/m, ""), {})).toThrow(/queue: missing/);
  });
});
