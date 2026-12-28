import { describe, expect, it } from "vitest";
import { requestReason } from "../src/core/request-reason.js";
import type { ReviewStep } from "../src/core/types.js";

const L3 = { strategyLevel: "L3" } as const;
const primary = (over: Partial<ReviewStep> = {}): ReviewStep => ({
  reviewer: "claude",
  role: "primary",
  state: "completed",
  ...over,
});
const coderabbit = (role: ReviewStep["role"]): ReviewStep => ({
  reviewer: "coderabbit",
  role,
  state: "planned",
});
const why = (p: Partial<ReviewStep>) => requestReason(L3, [primary(p), coderabbit("cascade")], 1);

describe("requestReason", () => {
  // Protects: a sampled review is not mistaken for one the first review's findings caused.
  it("says a sampled review does not follow from the other reviews", () => {
    const d = { ...L3, sampled: { reviewers: ["coderabbit"], rate: 0.3 } };
    expect(requestReason(d, [primary(), coderabbit("sample")], 1)).toBe(
      "picked for a sampled second review (30% of L3 pull requests), whatever the other reviews find.",
    );
  });

  // Protects: a cascade names what the previous reviewer did, in each way it can escalate.
  it("says what escalated a cascade", () => {
    expect(why({ maxSeverity: "high" })).toBe(
      "`claude` reported a finding of high severity, so the L3 strategy asks this reviewer next.",
    );
    expect(why({ severityUnknown: true, findingsCount: 2 })).toContain(
      "`claude` reported findings",
    );
    expect(why({ state: "unavailable" })).toContain("`claude` could not complete its review");
  });

  // Protects: a fallback names the reviewer it replaces, not one that did review.
  it("says whom a fallback stands in for", () => {
    const steps = [
      primary(),
      primary({ reviewer: "gpt", state: "failed" }),
      coderabbit("fallback"),
    ];
    expect(requestReason(L3, steps, 2)).toBe(
      "`gpt` could not complete the review, so this reviewer stands in.",
    );
  });

  // Protects: planned and audit reviews are told apart from the ones above.
  it("explains primary and audit reviews", () => {
    expect(requestReason(L3, [coderabbit("primary")], 0)).toBe(
      "the L3 strategy includes this review.",
    );
    expect(requestReason(L3, [primary(), coderabbit("audit")], 1)).toContain("lowered to L3");
  });

  // Protects: a reviewer name cannot mention a bot from the raw comment body.
  it("never writes a raw mention", () => {
    const steps = [primary({ reviewer: "@bot", state: "failed" }), coderabbit("fallback")];
    expect(requestReason(L3, steps, 1)).not.toContain("@bot");
  });
});
