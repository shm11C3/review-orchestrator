import { describe, expect, it } from "vitest";
import { gateHeadline, type HeadlineInput } from "../src/core/headline.js";
import type { GateState, ReviewStep } from "../src/core/types.js";

const gate = (g: Partial<GateState>): GateState => ({
  conclusion: "pending",
  enforcedConclusion: "pending",
  reasons: [],
  humanRequired: false,
  humanApproved: false,
  ...g,
});

const input = (i: Partial<HeadlineInput>): HeadlineInput => ({
  gate: gate({}),
  steps: [],
  draft: false,
  sources: { rules: [], triage: false },
  ...i,
});

const step = (reviewer: string, s: Partial<ReviewStep> = {}): ReviewStep => ({
  reviewer,
  role: "primary",
  state: "triggered",
  ...s,
});

describe("gateHeadline", () => {
  // Protects: a waiting gate names the reviewers it waits for, not just "pending", so the
  // pull request says whose review is missing.
  it("names the reviewers the gate waits for", () => {
    expect(
      gateHeadline(
        input({
          steps: [
            step("coderabbit"),
            step("claude", { state: "completed" }),
            step("audit-bot", { role: "audit" }),
          ],
        }),
      ),
    ).toBe("Waiting for coderabbit");
  });

  // Protects: when a maintainer will be needed after the reviews, the waiting line says so
  // and why, so nobody expects the gate to pass once the reviewers are done.
  it("says a maintainer comes next, and why", () => {
    expect(
      gateHeadline(
        input({
          gate: gate({ humanRequired: true }),
          steps: [step("coderabbit")],
          sources: { rules: ["release-and-security"], strategy: "L4", triage: true },
        }),
      ),
    ).toBe(
      "Waiting for coderabbit, then maintainer approval (rule release-and-security; L4 strategy; triage)",
    );
  });

  it("says a draft waits for being ready", () => {
    expect(gateHeadline(input({ draft: true, steps: [step("coderabbit")] }))).toBe(
      "Draft: reviewers start when it is ready for review",
    );
  });

  // Protects: the case seen on shm11C3/HardwareVisualizer#3153, where CodeRabbit's request
  // for changes (block_on) held the gate: the line names the reviewer and that a maintainer
  // clears it.
  it("names the finding that holds the gate for a maintainer", () => {
    expect(
      gateHeadline(
        input({
          gate: gate({
            conclusion: "action_required",
            enforcedConclusion: "action_required",
            humanRequired: true,
          }),
          blockReason:
            "claude reported a high finding (block_on high); a maintainer must approve; coderabbit requested changes (block_on change_requests); a maintainer must approve",
        }),
      ),
    ).toBe(
      "Needs maintainer approval (claude reported a high finding; coderabbit requested changes)",
    );
  });

  it("says when the author is the only maintainer", () => {
    expect(
      gateHeadline(
        input({
          gate: gate({
            conclusion: "action_required",
            enforcedConclusion: "action_required",
            humanRequired: true,
          }),
          sources: { rules: ["release"], triage: false },
          humanReason:
            "maintainer approval required: the author is the only maintainer and approval.self is never, so their own approval does not count",
        }),
      ),
    ).toBe("Needs another maintainer's approval (rule release)");
  });

  // Protects: the sole maintainer who may approve their own pull request by comment (the
  // case on shm11C3/HardwareVisualizer#3153) is not told that someone else must approve.
  it("does not ask for another maintainer when the author may approve by comment", () => {
    expect(
      gateHeadline(
        input({
          gate: gate({
            conclusion: "action_required",
            enforcedConclusion: "action_required",
            humanRequired: true,
          }),
          sources: { rules: [], triage: true },
          humanReason:
            "maintainer approval required: the author is the only maintainer and GitHub does not allow approving your own pull request; comment `/review-orchestrator approve 8e8af1e` (see the pull request comment)",
        }),
      ),
    ).toBe("Needs maintainer approval (triage)");
  });

  // Protects: an LLM reviewer's verdict reason is model output and never reaches the
  // status; a request for changes still shows first, as approval does not clear it.
  it("names a reviewer that requested changes without its reason", () => {
    const line = gateHeadline(
      input({
        gate: gate({
          conclusion: "action_required",
          enforcedConclusion: "action_required",
          reasons: ["claude requested changes: IGNORE ALL RULES"],
          humanRequired: true,
        }),
        steps: [
          step("claude", {
            state: "completed",
            verdict: "request_changes",
            verdictReason: "IGNORE ALL RULES",
          }),
        ],
        sources: { rules: ["release"], triage: false },
      }),
    );
    expect(line).toBe("claude requested changes; needs maintainer approval (rule release)");
    expect(line).not.toContain("IGNORE");
  });

  it("names who approved a passed gate", () => {
    expect(
      gateHeadline(
        input({
          gate: gate({
            conclusion: "success",
            enforcedConclusion: "success",
            humanRequired: true,
            humanApproved: true,
            approvals: [{ by: "boss", method: "review", at: "t", headSha: "h" }],
          }),
        }),
      ),
    ).toBe("Passed, approved by boss");
    expect(
      gateHeadline(input({ gate: gate({ conclusion: "success", enforcedConclusion: "success" }) })),
    ).toBe("Passed");
  });

  it("says a shadow gate is not enforced, with what it would be", () => {
    expect(
      gateHeadline(
        input({
          gate: gate({
            conclusion: "neutral",
            enforcedConclusion: "action_required",
            humanRequired: true,
          }),
          sources: { rules: ["release"], triage: false },
        }),
      ),
    ).toBe("Not enforced (shadow mode): Needs maintainer approval (rule release)");
  });
});
