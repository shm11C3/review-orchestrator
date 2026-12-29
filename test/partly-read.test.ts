import { describe, expect, it } from "vitest";
import { changeSize } from "../src/core/change-size.js";
import { advance, evaluateGate, partlyReadHead } from "../src/core/strategy.js";
import type { Level } from "../src/core/levels.js";
import type { ReviewStep } from "../src/core/types.js";
import { handlePullRequest } from "../src/engine/handle.js";
import { loadPolicy, PolicyError } from "../src/policy/load.js";
import type { StrategyConfig } from "../src/policy/schema.js";
import { FakeGitHub, FakeLlm, file, prContext, REPO } from "./fakes.js";
import { fixturePolicy, POLICY_YAML } from "./policy-fixture.js";

const SMALL = `${POLICY_YAML.replace(
  "    model: claude-opus-5-5\n",
  "    model: claude-opus-5-5\n    max_patch_chars: 200\n",
).replace(
  /L2: \{ type: cascade.*\}/,
  "L2: { type: review, reviewers: [self] }",
)}approval: { bot: when_gate_passes, human: [review, comment] }\n`;
const bigFile = file("src/`odd` @name.ts", { patch: `@@ -1 +1 @@\n${"+x\n".repeat(500)}` });

function run(policyText: string, verdict = "approve", files = [bigFile, file("src/b.ts")]) {
  const gh = new FakeGitHub();
  const pr = gh.addPr(1, files);
  const handle = () =>
    handlePullRequest({
      gh,
      repo: REPO,
      number: 1,
      env: { ANTHROPIC_API_KEY: "k" },
      policyText,
      noLlm: true,
      botLogin: gh.botLogin,
      llmFactory: () =>
        new FakeLlm({ review: { summary: "s", verdict, verdict_reason: "r", findings: [] } }),
    });
  const approve = () =>
    pr.reviews.push({
      id: 51,
      userLogin: "boss",
      state: "APPROVED",
      commitId: pr.pull.headSha,
      submittedAt: new Date().toISOString(),
      body: "",
    });
  return { gh, pr, handle, approve };
}

describe("a review that did not read the whole diff", () => {
  // Protects: fail closed, but clearable. HardwareVisualizer #3301 was held by a request for
  // changes that no approval could lift, although nothing was wrong with it.
  it("waits for a maintainer, names what was not read, and passes once approved", async () => {
    const { gh, pr, handle, approve } = run(SMALL);
    const { decision } = await handle();
    expect(decision.gate).toMatchObject({
      conclusion: "action_required",
      awaitingMaintainer: true,
      headline: "Needs maintainer approval (self did not read everything)",
    });
    expect(gh.createdReviews).toHaveLength(0);
    const guidance = pr.comments.at(-1)?.body ?? "";
    expect(guidance).toContain("`self` could not read the whole diff: 1 file(s) not read in full");
    // A path is the author's text: it cannot leave its code span or mention anyone.
    expect(guidance).not.toContain("@name");
    expect(guidance).toContain("'odd'");

    approve();
    expect((await handle()).decision.gate.conclusion).toBe("success");
    expect(gh.createdReviews).toHaveLength(1);
  });

  // Protects: a real request for changes is not lifted by approving the unread part.
  it("keeps the reviewer's own request for changes", async () => {
    const { handle, approve } = run(SMALL, "request_changes");
    approve();
    const { decision } = await handle();
    expect(decision.gate.conclusion).toBe("action_required");
    expect(decision.gate).not.toHaveProperty("awaitingMaintainer");
  });
});

const step = (reviewer: string, role: ReviewStep["role"], extra: Partial<ReviewStep> = {}) =>
  ({ reviewer, role, state: "completed", verdict: "approve", ...extra }) as ReviewStep;
const unread = { files: 2, names: ["a", "b"] };
const cascade: StrategyConfig = {
  type: "cascade",
  reviewers: ["a", "b"],
  escalate_on: { min_severity: "high" },
  require_human: false,
};

/** The gate after a partial first review and an unavailable next reviewer. */
const gate = (
  first: Partial<ReviewStep>,
  humanApproved: boolean,
  more: ReviewStep[] = [],
  level: Level = "L3",
) => {
  const steps = [
    step("a", "primary", { unread, ...first }),
    step("b", "cascade", { state: "unavailable" }),
    ...more,
  ];
  const blockReason = partlyReadHead(cascade, steps, level);
  return evaluateGate({
    level,
    strategy: cascade,
    steps,
    humanRequired: blockReason !== undefined,
    humanApproved,
    ...(blockReason ? { blockReason } : {}),
    mode: "enforce",
  });
};

const fallback = (state: ReviewStep["state"]) => [step("c", "fallback", { state })];

describe("partlyReadHead", () => {
  // Protects: in a chain the next reviewer gets the change, and its complete review is enough.
  it("moves a cascade on, and is met by another review that read everything", () => {
    const first = step("a", "primary", { unread });
    const planned = step("b", "cascade", { state: "planned" });
    expect(advance([first, planned], cascade).toTrigger).toEqual([1]);
    expect(partlyReadHead(cascade, [first, step("b", "cascade")], "L3")).toBeUndefined();
    expect(partlyReadHead(cascade, [first, step("b", "cascade", { unread })], "L3")).toContain(
      "a, b",
    );
    // A review of an earlier commit did not read this one.
    const old = step("b", "cascade", { reviewedHead: "old" });
    expect(partlyReadHead(cascade, [first, old], "L3")).toContain("a did not read everything");
  });

  // Protects: when the next reviewer cannot review, a maintainer can still clear the partial
  // review. A serious finding, or a fallback still to come, holds the gate as before.
  it("lets a maintainer clear a partial review when the next reviewer is unavailable", () => {
    expect(gate({}, false)).toMatchObject({
      conclusion: "action_required",
      awaitingMaintainer: true,
    });
    expect(gate({}, true).conclusion).toBe("success");
    expect(gate({ maxSeverity: "high" }, true).conclusion).toBe("action_required");
    expect(gate({}, false, fallback("triggered")).conclusion).toBe("pending");
    // From L3 up a complete fallback does not replace the required review, so a maintainer
    // still decides, and can. Below, it is enough.
    expect(gate({}, false, fallback("completed")).awaitingMaintainer).toBe(true);
    expect(gate({}, true, fallback("completed")).conclusion).toBe("success");
    expect(gate({}, false, fallback("completed"), "L2").conclusion).toBe("success");
  });

  // Protects: at L3 a fallback's review never lifts the block of unavailable required
  // reviewers, and reading less of the diff does not make it count for more.
  it("does not take a partial fallback review for a required one", () => {
    const only = [step("c", "fallback", { unread })];
    const complete = gate({ state: "unavailable" }, true, fallback("completed"));
    expect(complete.conclusion).toBe("action_required");
    expect(gate({ state: "unavailable" }, true, only).conclusion).toBe("action_required");
    expect(gate({ state: "unavailable" }, false, only, "L2").awaitingMaintainer).toBe(true);
  });

  // Protects: every reviewer of a `review` strategy is required, optional ones are not.
  it("holds for each required reviewer, never for an audit or a sample", () => {
    const review: StrategyConfig = { type: "review", reviewers: ["a", "b"], require_human: false };
    const complete = step("b", "primary");
    expect(
      partlyReadHead(review, [step("a", "primary", { unread }), complete], "L3"),
    ).toBeDefined();
    for (const role of ["audit", "sample"] as const) {
      expect(partlyReadHead(review, [step("a", role, { unread }), complete], "L3")).toBeUndefined();
    }
  });
});

const lines = (path: string, n: number, extra = {}) =>
  file(path, { additions: n, deletions: 0, changes: n, ...extra });

const withLimit = (limit: string) => `${POLICY_YAML}require_human_above: ${limit}\n`;

describe("require_human_above", () => {
  // Protects: off by default, and a limit needs a number and someone who can approve.
  it("is off by default and validated", () => {
    expect(fixturePolicy().policy.require_human_above).toBeUndefined();
    expect(changeSize(prContext([lines("a.ts", 9999)]), fixturePolicy().policy)).toBeUndefined();
    expect(() => loadPolicy(withLimit("{ exclude: [docs/**] }"), {})).toThrow(PolicyError);
    const nobody = withLimit("{ changed_lines: 10 }")
      .replace(/ {2}humans:\n.*\n.*\n/, "")
      .replaceAll(/,? ?require_human: true/g, "");
    expect(() => loadPolicy(nobody, {})).toThrow(PolicyError);
  });

  // Protects: what counts. Lock files and excluded paths do not, unless code moves into them.
  it("counts changed lines and files, without lock files and excluded paths", () => {
    const { policy } = loadPolicy(
      withLimit('{ changed_lines: 100, changed_files: 3, exclude: ["docs/**"] }'),
      {},
    );
    const size = (...files: ReturnType<typeof file>[]) => changeSize(prContext(files), policy);
    const noise = [lines("Cargo.lock", 5000), lines("docs/a.md", 5000)];
    expect(size(lines("a.ts", 100), ...noise)).toEqual({ lines: 100, files: 1 });
    expect(size(lines("a.ts", 101))?.above).toBe("101 changed lines (limit 100)");
    expect(size(lines("docs/a.ts", 101, { previousPath: "src/a.ts" }))?.above).toBeDefined();
    const four = ["a", "b", "c", "d"].map((n) => lines(`${n}.ts`, 1));
    expect(size(...four)?.above).toBe("4 changed files (limit 3)");
    const cut = changeSize(prContext([lines("a.ts", 1)], { filesTruncated: true }), policy);
    expect(cut?.above).toContain("more files than GitHub lists");
  });

  // Protects: a large change needs a maintainer even when it was read in full and approved, and
  // the level and the reviewers stay as they were.
  it("asks for a maintainer whatever the reviewers say, and passes once approved", async () => {
    const files = [lines("src/a.ts", 500)];
    const plain = await run(POLICY_YAML, "approve", files).handle();
    expect(plain.decision.gate.conclusion).toBe("success");

    const { pr, handle, approve } = run(withLimit("{ changed_lines: 100 }"), "approve", files);
    const { decision } = await handle();
    expect(decision.strategyLevel).toBe(plain.decision.strategyLevel);
    expect(decision.steps.map((s) => s.reviewer)).toEqual(
      plain.decision.steps.map((s) => s.reviewer),
    );
    expect(decision.gate).toMatchObject({
      conclusion: "action_required",
      awaitingMaintainer: true,
      headline: "Needs maintainer approval (large change: 500 changed lines (limit 100))",
    });
    expect(pr.comments.at(-1)?.body).toContain("the change is large: 500 changed lines");
    approve();
    expect((await handle()).decision.gate.conclusion).toBe("success");
  });

  // Protects: it holds at a level without any review, too.
  it("applies where the strategy skips review", async () => {
    const { handle } = run(withLimit("{ changed_lines: 100 }"), "approve", [
      lines("docs/a.md", 500),
    ]);
    const { decision } = await handle();
    expect(decision.strategyLevel).toBe("L0");
    expect(decision.gate.awaitingMaintainer).toBe(true);
  });
});
