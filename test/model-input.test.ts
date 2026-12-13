import { describe, expect, it } from "vitest";
import { SelfReviewer } from "../src/adapters/self.js";
import type { RunContext } from "../src/adapters/types.js";
import { evaluateRules } from "../src/core/rules.js";
import { loadPolicy, PolicyError } from "../src/policy/load.js";
import { buildTriagePrompt, runTriage } from "../src/triage/index.js";
import { FakeGitHub, FakeLlm, file, prContext, REPO } from "./fakes.js";
import { fixturePolicy, POLICY_YAML } from "./policy-fixture.js";

const { policy } = fixturePolicy();
const rule = (ctx: ReturnType<typeof prContext>) => evaluateRules(ctx, policy);
const SECRET = "SECRET_SENSOR_REGISTER_0xDEADBEEF";
const EXCLUDE = ["docs/specs/sensors/**"];

describe("model_input in the policy", () => {
  it("defaults to withholding nothing", () => {
    expect(policy.model_input).toEqual({ exclude: [] });
    expect(loadPolicy(`${POLICY_YAML}model_input: {}\n`, {}).policy.model_input.exclude).toEqual(
      [],
    );
  });

  it("rejects an empty pattern, which would silently match nothing", () => {
    expect(() => loadPolicy(`${POLICY_YAML}model_input:\n  exclude: [""]\n`, {})).toThrow(
      PolicyError,
    );
  });
});

describe("buildTriagePrompt: withheld files", () => {
  const ctx = prContext([
    file("docs/specs/sensors/amd.md", { patch: `+${SECRET}` }),
    file("src/a.ts", { patch: "+visible" }),
  ]);

  it("never contains a withheld patch but still lists the path with a marker", () => {
    const { user, withheld } = buildTriagePrompt(ctx, rule(ctx), 10_000, EXCLUDE);
    expect(withheld).toBe(1);
    expect(user).not.toContain(SECRET);
    expect(user).toContain("docs/specs/sensors/amd.md\t(content withheld by policy)");
    expect(user).toContain("--- docs/specs/sensors/amd.md\n(content withheld by policy)");
    expect(user).toContain("the content of 1 file(s) was withheld");
    expect(user).toContain("+visible");
  });

  it("sends everything and no note when nothing is excluded", () => {
    const { user, withheld } = buildTriagePrompt(ctx, rule(ctx), 10_000);
    expect(withheld).toBe(0);
    expect(user).toContain(SECRET);
    expect(user).not.toContain("withheld");
  });

  it("does not spend patch budget on withheld files", () => {
    const big = prContext([
      file("docs/specs/sensors/big.md", { patch: "x".repeat(5_000) }),
      file("src/a.ts", { patch: "y".repeat(100) }),
    ]);
    const { user, truncated } = buildTriagePrompt(big, rule(big), 500, EXCLUDE);
    expect(truncated).toBe(false);
    expect(user).toContain("y".repeat(100));
  });

  it("withholds a file renamed out of an excluded path", () => {
    const moved = prContext([
      file("src/moved.md", {
        status: "renamed",
        previousPath: "docs/specs/sensors/old.md",
        patch: `+${SECRET}`,
      }),
    ]);
    const { user, withheld } = buildTriagePrompt(moved, rule(moved), 10_000, EXCLUDE);
    expect(withheld).toBe(1);
    expect(user).not.toContain(SECRET);
  });
});

describe("runTriage: withheld files", () => {
  const ctx = prContext([file("docs/specs/sensors/a.md", { patch: `+${SECRET}` })]);

  it("sends no withheld content to the model and records the count", async () => {
    const llm = new FakeLlm({
      triage: { proposed_level: "L2", reasons: [], confidence: 1, requires_maintainer: false },
    });
    const t = await runTriage(llm, ctx, rule(ctx), 10_000, {}, EXCLUDE);
    expect(llm.calls[0]?.user).not.toContain(SECRET);
    expect(t.withheldFiles).toBe(1);
  });

  it("records the count even when the call fails", async () => {
    const t = await runTriage(
      new FakeLlm({ triage: new Error("boom") }),
      ctx,
      rule(ctx),
      10_000,
      {},
      EXCLUDE,
    );
    expect(t).toMatchObject({ ok: false, withheldFiles: 1 });
  });

  it("omits the count when nothing was withheld", async () => {
    const llm = new FakeLlm({
      triage: { proposed_level: "L2", reasons: [], confidence: 1, requires_maintainer: false },
    });
    const t = await runTriage(llm, ctx, rule(ctx), 10_000);
    expect(t).not.toHaveProperty("withheldFiles");
  });
});

function run(ctx: ReturnType<typeof prContext>) {
  const gh = new FakeGitHub();
  const pr = gh.addPr(1, ctx.files);
  const rc: RunContext = {
    gh,
    repo: REPO,
    ctx,
    policy,
    env: {},
    dryRun: false,
    now: () => new Date("2026-12-12T00:00:00Z"),
    debounce: async () => "ready",
    log: () => {},
  };
  return { rc, pr };
}
const review = () =>
  new FakeLlm({
    review: { summary: "ok", verdict: "approve", verdict_reason: "looks fine", findings: [] },
  });

describe("SelfReviewer: withheld files", () => {
  it("does not call the LLM when every changed file is withheld, so a fallback can take over", async () => {
    const llm = review();
    const { rc, pr } = run(prContext([file("docs/specs/sensors/a.md", { patch: SECRET })]));
    const gh = rc.gh as FakeGitHub;
    const r = await new SelfReviewer("self", llm, 50_000, EXCLUDE).trigger(rc);
    expect(llm.calls).toHaveLength(0);
    expect(pr.comments).toHaveLength(0);
    expect(gh.commentReviews).toHaveLength(0);
    expect(r).toMatchObject({
      state: "unavailable",
      note: "all changed files are withheld from model input",
    });
  });

  it("reviews the rest, keeps withheld content out, and says what was not reviewed", async () => {
    const llm = review();
    const { rc } = run(
      prContext([
        file("docs/specs/sensors/a.md", { patch: SECRET }),
        file("src/a.ts", { patch: "+visible" }),
      ]),
    );
    const r = await new SelfReviewer("self", llm, 50_000, EXCLUDE).trigger(rc);
    expect(llm.calls[0]?.user).not.toContain(SECRET);
    expect(r.state).toBe("completed");
    expect(r.note).toContain("1 file(s) withheld");
    const body = (rc.gh as FakeGitHub).commentReviews[0]?.body;
    expect(body).toContain("_Not reviewed: 1 file(s) withheld");
    expect(body).toContain("`docs/specs/sensors/a.md`");
  });
});
