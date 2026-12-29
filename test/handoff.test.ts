import { describe, expect, it } from "vitest";
import { CODERABBIT_RATE_LIMIT_MARKER, CodeRabbitReviewer } from "../src/adapters/coderabbit.js";
import { SelfReviewer } from "../src/adapters/self.js";
import type { ReviewerAdapter } from "../src/adapters/types.js";
import type { Decision } from "../src/core/types.js";
import { handlePullRequest } from "../src/engine/handle.js";
import { loadPolicy } from "../src/policy/load.js";
import { FakeGitHub, FakeLlm, file, REPO } from "./fakes.js";
import { POLICY_YAML } from "./policy-fixture.js";

const HANDOFF =
  "L3: { type: handoff, reviewers: [coderabbit, self], wait_minutes: 10, block_on: { min_severity: high } }";
const YAML = POLICY_YAML.replace(/L3: \{ type: review.*\}/, HANDOFF);
const START = Date.parse("2026-12-30T00:00:00Z");

/** The clock moves only while a run sleeps; `events` happen when it passes their minute. */
function setup(yaml = YAML) {
  const gh = new FakeGitHub();
  gh.files.set("base:.review-policy.yaml", yaml);
  const pr = gh.addPr(1, [file("apps/api/src/server.ts", { blobSha: "apps/api/src/server.ts" })]);
  let clock = START;
  let events: [number, () => void][] = [];
  const review = new FakeLlm({
    review: { summary: "ok", verdict: "approve", verdict_reason: "fine", findings: [] },
  });
  const triage = new FakeLlm({
    triage: { proposed_level: "L3", reasons: [], confidence: 1, requires_maintainer: false },
  });
  const adapters = new Map<string, ReviewerAdapter>([
    ["self", new SelfReviewer("self", review, 50_000)],
    [
      "coderabbit",
      new CodeRabbitReviewer("coderabbit", {
        adapter: "coderabbit",
        trigger: "comment",
        label: "x",
        bot_login: "coderabbitai[bot]",
        budget: { max_per_head: 1, debounce_seconds: 0 },
      }),
    ],
  ]);
  const minutes = () => (clock - START) / 60_000;
  const at = (m: number, f: () => void) => events.push([m, f]);
  const run = async (extra = {}): Promise<Decision> => {
    const r = await handlePullRequest({
      gh,
      repo: REPO,
      number: 1,
      env: {},
      adapters,
      llmFactory: () => triage,
      now: () => new Date(clock),
      sleep: async (ms) => {
        clock += ms;
        const due = events.filter(([m]) => m <= minutes());
        events = events.filter(([m]) => m > minutes());
        for (const [, f] of due) f();
      },
      ...extra,
    });
    if (!("decision" in r)) throw new Error("skipped");
    return r.decision;
  };
  const crReviews = (state = "COMMENTED") => {
    pr.reviews.push({
      id: 100 + pr.reviews.length,
      userLogin: "coderabbitai[bot]",
      state,
      commitId: pr.pull.headSha,
      submittedAt: new Date(clock).toISOString(),
      body: "review",
    });
  };
  const push = (sha: string, path = `apps/api/src/${sha}.ts`) => {
    pr.pull.headSha = sha;
    pr.files = [file(path, { blobSha: path })];
  };
  const asked = () => pr.comments.filter((c) => c.body.startsWith("@coderabbitai review")).length;
  return { gh, adapters, pr, review, run, at, crReviews, push, asked, minutes };
}

const states = (d: Decision) => d.steps.map((s) => `${s.reviewer}:${s.state}`);

const load = (r: string) => () =>
  loadPolicy(YAML.replace("reviewers: [coderabbit, self], wait", `reviewers: ${r}, wait`), {});

describe("handoff strategy", () => {
  it("the first reviewer alone reviews the first head, and the run waits for it", async () => {
    const t = setup();
    t.at(4, t.crReviews);
    const d = await t.run();
    expect(states(d)).toEqual(["coderabbit:completed", "self:skipped"]);
    expect(d.gate.conclusion).toBe("success");
    expect(t.review.calls).toHaveLength(0);
    expect(t.minutes()).toBe(4);
  });

  it("the second reviewer reviews later pushes and the first is not asked again", async () => {
    const t = setup();
    t.at(1, t.crReviews);
    await t.run();
    t.push("next");
    const d = await t.run();
    expect(states(d)).toEqual(["coderabbit:completed", "self:completed"]);
    expect(d.gate.conclusion).toBe("success");
    expect(t.review.calls).toHaveLength(1);
    expect(t.asked()).toBe(1);
  });

  it("the second stands in at once when the first is rate limited, and that satisfies L3", async () => {
    const t = setup();
    t.at(1, () =>
      t.pr.comments.push({
        userLogin: "coderabbitai[bot]",
        body: CODERABBIT_RATE_LIMIT_MARKER,
        createdAt: "2026-12-30T00:00:30Z",
      }),
    );
    const d = await t.run();
    expect(states(d)).toEqual(["coderabbit:unavailable", "self:completed"]);
    expect(d.gate.conclusion).toBe("success");
    expect(t.minutes()).toBe(1);
    // The first reviewer has not reviewed yet, so the next push asks it again.
    t.push("next");
    t.at(2, t.crReviews);
    expect(states(await t.run())).toEqual(["coderabbit:completed", "self:skipped"]);
    expect(t.asked()).toBe(2);
  });

  it("the second stands in after wait_minutes without an answer", async () => {
    const t = setup();
    const d = await t.run();
    expect(d.steps[0]).toMatchObject({
      state: "unavailable",
      timedOut: true,
      note: "no review within 10 minutes",
    });
    expect(states(d)[1]).toBe("self:completed");
    expect(d.gate.conclusion).toBe("success");
    expect(t.minutes()).toBe(10);
  });

  it("a change request that arrives after the wait still holds the gate", async () => {
    const t = setup();
    await t.run();
    t.crReviews("CHANGES_REQUESTED");
    const d = await t.run({ existingOnly: true });
    expect(states(d)).toEqual(["coderabbit:completed", "self:completed"]);
    expect(d.gate.conclusion).toBe("action_required");
    expect(d.gate.reasons.join()).toContain("coderabbit requested changes");
    expect(t.review.calls).toHaveLength(1);
  });

  it("a late review of the head satisfies the gate when the second reviewer failed", async () => {
    const t = setup();
    const first = await t.run({ adapters: new Map([...t.adapters].slice(1)) });
    expect(states(first)).toEqual(["coderabbit:unavailable", "self:unavailable"]);
    expect(first.gate.conclusion).toBe("action_required");
    t.crReviews();
    const d = await t.run({ existingOnly: true });
    expect(states(d)).toEqual(["coderabbit:completed", "self:unavailable"]);
    expect(d.gate.conclusion).toBe("success");
  });

  it("a change request of the first reviewer carries to later pushes", async () => {
    const t = setup();
    t.at(1, () => t.crReviews("CHANGES_REQUESTED"));
    await t.run();
    t.push("next");
    const d = await t.run();
    expect(states(d)[1]).toBe("self:completed");
    expect(d.gate.conclusion).toBe("action_required");
  });

  it("a rebase without changes does not start the second reviewer", async () => {
    const t = setup();
    t.gh.earlierHeads.set(1, ["rebased", "head1"]);
    t.at(1, t.crReviews);
    await t.run();
    t.push("rebased", "apps/api/src/server.ts");
    const d = await t.run();
    expect(d.carriedFrom).toBe("head1");
    expect(states(d)).toEqual(["coderabbit:completed", "self:skipped"]);
    expect(d.gate.conclusion).toBe("success");
    expect(t.review.calls).toHaveLength(0);
  });

  it("needs a maintainer when neither could review", async () => {
    const t = setup();
    const failing = new Map<string, ReviewerAdapter>();
    const d = await t.run({ adapters: failing });
    expect(states(d)).toEqual(["coderabbit:unavailable", "self:unavailable"]);
    expect(d.gate.conclusion).toBe("action_required");
    expect(d.gate.reasons.join()).toContain("nobody else reviewed this commit");
  });

  // Protects: while the second reviewer is down, later pushes are no dead end.
  it("a maintainer's approval clears a later push the second reviewer could not review", async () => {
    const t = setup();
    t.at(1, t.crReviews);
    await t.run();
    t.push("next");
    t.adapters.set(
      "self",
      new SelfReviewer("self", new FakeLlm({ review: new Error("limit") }), 50_000),
    );
    const d = await t.run();
    expect(states(d)).toEqual(["coderabbit:completed", "self:unavailable"]);
    expect(d.gate).toMatchObject({ conclusion: "action_required", awaitingMaintainer: true });
    expect(d.gate.headline).toContain("needs maintainer approval");
    expect(t.pr.comments.at(-1)?.body).toContain("nobody else reviewed this commit");
    t.pr.reviews.push({
      id: 900,
      userLogin: "boss",
      state: "APPROVED",
      commitId: "next",
      submittedAt: "2026-12-30T01:00:00Z",
    });
    const cleared = await t.run();
    expect(cleared.gate.conclusion).toBe("success");
    expect(cleared.gate.headline).toBe("Passed, approved by boss");
  });

  it("a scheduled runner (the App) does not sleep: it asks to be run at the deadline", async () => {
    const t = setup();
    const deadlines: Date[] = [];
    const awaitReviewer = async (d: Date) => {
      deadlines.push(d);
      return "wait" as const;
    };
    const d = await t.run({ awaitReviewer });
    expect(states(d)).toEqual(["coderabbit:triggered", "self:planned"]);
    expect(d.gate.conclusion).toBe("pending");
    expect(deadlines.map((x) => x.toISOString())).toEqual(["2026-12-30T00:10:00.000Z"]);
  });

  it("stops waiting even when the clock does not move", async () => {
    const t = setup();
    const d = await t.run({ now: () => new Date(START), sleep: async () => {} });
    expect(states(d)).toEqual(["coderabbit:unavailable", "self:completed"]);
  });

  it("shadow mode does not wait", async () => {
    const t = setup(YAML.replace("mode: enforce", "mode: shadow"));
    const d = await t.run();
    expect(t.minutes()).toBe(0);
    expect(states(d)).toEqual(["coderabbit:triggered", "self:planned"]);
  });

  it("the policy needs two different reviewers", () => {
    expect(load("[coderabbit]")).toThrow("exactly two reviewers");
    expect(load("[self, self]")).toThrow("two different reviewers");
    expect(load("[humans, self]")).toThrow("human reviewer");
    expect(load("[coderabbit, nobody]")).toThrow("unknown reviewer");
    expect(load("[self, coderabbit]")).toThrow("must be a coderabbit reviewer");
    expect(load("[coderabbit, self]")).not.toThrow("handoff");
  });
});
