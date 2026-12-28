import { describe, expect, it } from "vitest";
import { CODERABBIT_TRIGGER_MARKER, CodeRabbitReviewer } from "../src/adapters/coderabbit.js";
import type { RunContext } from "../src/adapters/types.js";
import type { ReviewStep } from "../src/core/types.js";
import { FakeGitHub, file, prContext, REPO } from "./fakes.js";
import { fixturePolicy } from "./policy-fixture.js";

const HEAD = "abcdef1234567";
const STEP: ReviewStep = { reviewer: "coderabbit", role: "primary", state: "planned" };

function reviewer(trigger: "comment" | "label", maxPerHead = 1) {
  return new CodeRabbitReviewer("coderabbit", {
    adapter: "coderabbit",
    trigger,
    label: "coderabbit-review",
    bot_login: "coderabbitai[bot]",
    budget: { max_per_head: maxPerHead, debounce_seconds: 180 },
  });
}

function setup() {
  const gh = new FakeGitHub();
  const files = [file("src/a.ts")];
  const pr = gh.addPr(1, files);
  const logs: string[] = [];
  const run = (debounce: RunContext["debounce"] = async () => "ready"): RunContext => ({
    gh,
    repo: REPO,
    ctx: prContext(files, { headSha: HEAD }),
    policy: fixturePolicy().policy,
    env: {},
    dryRun: false,
    now: () => new Date("2026-12-13T00:00:00Z"),
    debounce,
    log: (m) => logs.push(m),
  });
  return { gh, pr, run, logs };
}

const markers = (pr: { comments: { id?: number; body: string }[] }) =>
  pr.comments.filter((c) => c.body.includes(CODERABBIT_TRIGGER_MARKER));

/** A debounce that returns only once `parties` runs are sleeping in it at the same time. */
function barrier(parties: number): RunContext["debounce"] {
  let waiting = 0;
  let release!: () => void;
  const all = new Promise<void>((r) => (release = r));
  return async () => {
    if (++waiting >= parties) release();
    await all;
    return "ready";
  };
}

describe("CodeRabbitReviewer.trigger: concurrent runs for one head", () => {
  it("leaves exactly one trigger comment when two runs pass the early check together (comment mode)", async () => {
    // Protects: a push run and a re-evaluation run that both slept through the debounce do
    // not both post `@coderabbitai review` (each would start a paid review).
    const { gh, pr, run } = setup();
    const posted: string[] = [];
    const create = gh.createIssueComment.bind(gh);
    gh.createIssueComment = async (r, n, body) => {
      posted.push(body);
      return create(r, n, body);
    };
    const wait = barrier(2);
    const r = reviewer("comment");
    await Promise.all([r.trigger(run(wait), STEP), r.trigger(run(wait), STEP)]);
    expect(markers(pr)).toHaveLength(1);
    // Every request ever posted, not only the surviving ones: deleting a request afterwards
    // would not stop CodeRabbit from acting on it.
    expect(posted.filter((b) => b.includes("@coderabbitai"))).toEqual(["@coderabbitai review"]);
  });

  it("releases its claim when the request cannot be sent, so a later run retries", async () => {
    // Protects: a transient GitHub failure while toggling the label must not use up the
    // commit's review budget for good.
    const { gh, pr, run } = setup();
    const add = gh.addLabels.bind(gh);
    gh.addLabels = async () => {
      throw new Error("502 from GitHub");
    };
    const r = reviewer("label");
    await expect(r.trigger(run(barrier(1)), STEP)).rejects.toThrow("502");
    expect(markers(pr)).toHaveLength(0);
    gh.addLabels = add;
    const retry = await r.trigger(run(barrier(1)), STEP);
    expect(retry.state).toBe("triggered");
    expect(retry.note).toBeUndefined();
    expect(markers(pr)).toHaveLength(1);
  });

  it("re-adds the label exactly once when two runs pass the early check together (label mode)", async () => {
    // Protects: concurrent runs do not each remove and re-add the label, which can start a
    // CodeRabbit review per re-add.
    const { gh, pr, run } = setup();
    let adds = 0;
    const add = gh.addLabels.bind(gh);
    gh.addLabels = async (r, n, labels) => {
      adds++;
      return add(r, n, labels);
    };
    const wait = barrier(2);
    const r = reviewer("label");
    const out = await Promise.all([r.trigger(run(wait), STEP), r.trigger(run(wait), STEP)]);
    expect(adds).toBe(1);
    expect(markers(pr)).toHaveLength(1);
    expect(pr.pull.labels).toEqual(["coderabbit-review"]);
    expect(out.every((u) => u.state === "triggered")).toBe(true);
  });

  it("honours max_per_head above one: only the first N claims survive", async () => {
    // Protects: the winners are the first max_per_head comment ids, not just the first one.
    const { pr, run } = setup();
    const wait = barrier(3);
    const r = reviewer("comment", 2);
    await Promise.all([1, 2, 3].map(() => r.trigger(run(wait), STEP)));
    expect(markers(pr)).toHaveLength(2);
  });
});

describe("CodeRabbitReviewer.trigger: claim and reconcile", () => {
  it("does not post when a marker appeared while the run was debouncing", async () => {
    // Protects: the max_per_head check is repeated after the debounce sleep.
    const { gh, pr, run } = setup();
    const r = reviewer("comment");
    const out = await r.trigger(
      run(async () => {
        await gh.createIssueComment(
          REPO,
          1,
          `@coderabbitai review\n\n<!-- ${CODERABBIT_TRIGGER_MARKER}:${HEAD} -->`,
        );
        return "ready";
      }),
      STEP,
    );
    expect(markers(pr)).toHaveLength(1);
    expect(out.note).toBe("already triggered for this commit");
  });

  it("deletes its own claim comment when another run's earlier comment wins", async () => {
    // Protects: a losing duplicate is removed from the pull request, not just ignored.
    const { gh, pr, run } = setup();
    const winnerId = await gh.createIssueComment(
      REPO,
      1,
      `x\n<!-- ${CODERABBIT_TRIGGER_MARKER}:${HEAD} -->`,
    );
    // Force the run past both checks by listing no markers until it has posted.
    const real = gh.listIssueComments.bind(gh);
    let calls = 0;
    gh.listIssueComments = async (...a) => (++calls <= 2 ? [] : real(...a));
    const out = await reviewer("comment").trigger(run(), STEP);
    expect(out.note).toBe("already triggered for this commit");
    expect(markers(pr).map((c) => c.id)).toEqual([winnerId]);
  });

  it("keeps going when deleting the losing comment fails", async () => {
    // Protects: a failed best-effort delete is logged and does not fail the review run.
    const { gh, run, logs } = setup();
    await gh.createIssueComment(REPO, 1, `x\n<!-- ${CODERABBIT_TRIGGER_MARKER}:${HEAD} -->`);
    const real = gh.listIssueComments.bind(gh);
    let calls = 0;
    // Empty for the approval lookup and both early checks, so this run posts a claim.
    gh.listIssueComments = async (...a) => (++calls <= 3 ? [] : real(...a));
    gh.deleteIssueComment = async () => {
      throw new Error("boom");
    };
    const out = await reviewer("comment").trigger(run(), STEP);
    expect(out.state).toBe("triggered");
    expect(logs.join("\n")).toContain("boom");
  });

  it("records a marker in label mode so a later run does not re-add the label", async () => {
    // Protects: max_per_head counts label requests, which used to leave no trace.
    const { gh, pr, run } = setup();
    let adds = 0;
    const add = gh.addLabels.bind(gh);
    gh.addLabels = async (r, n, labels) => {
      adds++;
      return add(r, n, labels);
    };
    const r = reviewer("label");
    await r.trigger(run(), STEP);
    await r.trigger(run(), STEP);
    expect(adds).toBe(1);
    expect(markers(pr)).toHaveLength(1);
    expect(markers(pr)[0]?.body).toBe(
      `Requested a CodeRabbit review with the \`coderabbit-review\` label for \`abcdef1\`.\n\n<!-- ${CODERABBIT_TRIGGER_MARKER}:${HEAD} -->`,
    );
    expect(markers(pr)[0]?.body).not.toContain("@coderabbitai");
  });

  it("says why the review was requested, without waking CodeRabbit", async () => {
    // Protects: the request comment carries the plan's reason and still mentions nobody.
    const { pr, run } = setup();
    await reviewer("label").trigger(run(), STEP, "the L4 strategy includes this review.");
    expect(markers(pr)[0]?.body).toBe(
      `Requested a CodeRabbit review with the \`coderabbit-review\` label for \`abcdef1\`.\n\nWhy: the L4 strategy includes this review.\n\n<!-- ${CODERABBIT_TRIGGER_MARKER}:${HEAD} -->`,
    );
  });

  it("does not claim anything on a dry run or while debounce says wait", async () => {
    // Protects: debounce "wait" and dry run stay free of writes.
    const { pr, run } = setup();
    const r = reviewer("comment");
    expect(
      (
        await r.trigger(
          run(async () => "wait"),
          STEP,
        )
      ).note,
    ).toContain("waiting");
    expect((await r.trigger({ ...run(), dryRun: true }, STEP)).state).toBe("skipped");
    expect(pr.comments).toHaveLength(0);
  });
});

const OLD_REVIEW = {
  id: 5,
  userLogin: "coderabbitai[bot]",
  state: "COMMENTED",
  commitId: "old1234567",
  submittedAt: "2026-12-13T00:00:00Z",
};

describe("CodeRabbitReviewer: earlier reviews", () => {
  it("does not request when a review of the previous head arrives during the debounce", async () => {
    // Protects: the review is looked for again after the sleep, so no paid request follows it.
    const { pr, run } = setup();
    const out = await reviewer("comment").trigger(
      run(async () => {
        pr.reviews.push(OLD_REVIEW);
        return "ready";
      }),
      STEP,
    );
    expect(out).toMatchObject({ state: "completed", reviewedHead: "old1234567" });
    expect(pr.comments).toHaveLength(0);
  });

  it("counts only the current head for a passive step", async () => {
    // Protects: shadow mode observes the service's own review of each head.
    const { pr, run } = setup();
    pr.reviews.push(OLD_REVIEW);
    const out = await reviewer("comment").observe(run(), {
      ...STEP,
      state: "triggered",
      passive: true,
    });
    expect(out).toEqual({});
  });
});
