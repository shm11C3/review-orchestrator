import { describe, expect, it } from "vitest";
import {
  SelfReviewer,
  buildReviewSystemPrompt,
  renderSelfReview,
  toVerdict,
} from "../src/adapters/self.js";
import type { RunContext } from "../src/adapters/types.js";
import { FakeGitHub, FakeLlm, file, prContext, REPO } from "./fakes.js";
import { fixturePolicy } from "./policy-fixture.js";

function run(files = [file("src/a.ts")]) {
  const gh = new FakeGitHub();
  gh.addPr(1, files);
  const rc: RunContext = {
    gh,
    repo: REPO,
    ctx: prContext(files, { headSha: "abcdef1234567" }),
    policy: fixturePolicy().policy,
    env: {},
    dryRun: false,
    now: () => new Date("2026-12-12T00:00:00Z"),
    debounce: async () => "ready",
    log: () => {},
  };
  return { gh, rc };
}

const reviewWith = (out: Record<string, unknown>, maxPatchChars = 50_000) =>
  new SelfReviewer(
    "self",
    new FakeLlm({ review: { summary: "s", findings: [], ...out } }),
    maxPatchChars,
  );

describe("toVerdict", () => {
  // Protects: fail closed. Only an exact "approve" approves; anything else asks for changes.
  it("approves only on exactly approve and treats everything else as request_changes", () => {
    expect(toVerdict("approve")).toBe("approve");
    expect(toVerdict(" Approve\n")).toBe("approve");
    for (const raw of ["request_changes", "approved", "lgtm", "", "approve!", "reject"]) {
      expect(toVerdict(raw)).toBe("request_changes");
    }
  });
});

describe("SelfReviewer verdict", () => {
  // Protects: the verdict reaches the step (for the gate) and the top of the posted review.
  it("records the verdict and shows it at the top of the review body", async () => {
    const { gh, rc } = run();
    const step = await reviewWith({
      verdict: "request_changes",
      verdict_reason: "  missing\nerror handling ",
    }).trigger(rc);
    expect(step).toMatchObject({
      state: "completed",
      verdict: "request_changes",
      verdictReason: "missing error handling",
    });
    const body = gh.commentReviews[0]?.body.split("\n") ?? [];
    expect(body[1]).toContain("Automated review");
    expect(body[3]).toBe("**Verdict: request changes** – missing error handling");
  });

  // Protects: an unclear answer never approves.
  it("fails closed on an unknown verdict", async () => {
    const { rc } = run();
    const step = await reviewWith({ verdict: "looks good to me", verdict_reason: "" }).trigger(rc);
    expect(step).toMatchObject({ state: "completed", verdict: "request_changes" });
    expect(step).not.toHaveProperty("verdictReason");
  });

  // Protects: an answer without the verdict fields is a failed review (no verdict), never an approval.
  it("leaves a response without a verdict unavailable, with no verdict", async () => {
    const { rc } = run();
    const llm = new FakeLlm({ review: { summary: "s", findings: [] } });
    const step = await new SelfReviewer("self", llm, 50_000).trigger(rc);
    expect(step.state).toBe("unavailable");
    expect(step).not.toHaveProperty("verdict");
  });

  // Protects: an LLM failure has no verdict, so the strategy's fallback logic applies.
  it("has no verdict when the LLM call fails", async () => {
    const { rc } = run();
    const llm = new FakeLlm({ review: new Error("overloaded") });
    const step = await new SelfReviewer("self", llm, 50_000).trigger(rc);
    expect(step.state).toBe("unavailable");
    expect(step.verdict).toBeUndefined();
  });

  // Protects: the model cannot approve code it was not shown.
  it("does not approve a diff that was truncated for review", async () => {
    const big = file("src/a.ts", { patch: `@@ -1 +1 @@\n${"+x\n".repeat(5000)}` });
    const { gh, rc } = run([big]);
    const step = await reviewWith({ verdict: "approve", verdict_reason: "fine" }, 500).trigger(rc);
    expect(step).toMatchObject({ state: "completed", verdict: "request_changes" });
    expect(step.verdictReason).toContain("not read in full: src/a.ts");
    expect(gh.commentReviews[0]?.body).toContain("Verdict: request changes");
  });

  // Protects: optional full-file context that did not fit never blocks an approval on a
  // diff the model saw in full.
  it("still approves when only the optional full-file context was omitted", async () => {
    const small = { ...file("src/a.ts", { patch: "@@ -1 +1 @@\n+x" }), blobSha: "b1" };
    const { gh, rc } = run([small]);
    gh.blobs.set("b1", "y".repeat(10_000));
    const reviewer = new SelfReviewer(
      "self",
      new FakeLlm({
        review: { summary: "s", findings: [], verdict: "approve", verdict_reason: "ok" },
      }),
      500,
      [],
      { fullFiles: true },
    );
    const step = await reviewer.trigger(rc);
    expect(step).toMatchObject({ state: "completed", verdict: "approve" });
    expect(step.note).toContain("full-file context omitted");
  });

  // Protects: the system prompt tells the model what each verdict means.
  it("explains approve and request_changes in the system prompt", () => {
    const prompt = buildReviewSystemPrompt();
    expect(prompt).toContain('"approve"');
    expect(prompt).toContain("minor nits do not block");
    expect(prompt).toContain('"request_changes"');
  });

  it("renders no verdict line when there is none", () => {
    expect(renderSelfReview("self", "abcdef1", "s", [])).not.toContain("Verdict");
  });
});
