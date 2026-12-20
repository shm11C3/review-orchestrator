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

  // Protects: a fallback or a later cascade step is planned from the start but only runs
  // if an earlier step is unavailable or escalates; naming it would send people waiting
  // for a review that may never be requested.
  it("does not name dormant fallback or cascade steps", () => {
    expect(
      gateHeadline(
        input({
          steps: [
            step("claude"),
            step("codex", { role: "cascade", state: "planned" }),
            step("gpt", { role: "fallback", state: "planned" }),
          ],
        }),
      ),
    ).toBe("Waiting for claude");
    // Once the cascade step is the one under way, it is named.
    expect(
      gateHeadline(
        input({
          steps: [
            step("claude", { state: "completed" }),
            step("codex", { role: "cascade", state: "triggered" }),
            step("gpt", { role: "fallback", state: "planned" }),
          ],
        }),
      ),
    ).toBe("Waiting for codex");
    // A step an adapter deferred stays planned: the first open step is what the gate waits on.
    expect(
      gateHeadline(
        input({
          steps: [
            step("claude", { state: "completed" }),
            step("coderabbit", { role: "cascade", state: "planned" }),
            step("gpt", { role: "fallback", state: "planned" }),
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

  // Protects: a missing required review still holds the gate after a maintainer approves,
  // so it is named alongside the approval, not hidden behind it.
  it("keeps an unavailable required reviewer next to the maintainer requirement", () => {
    expect(
      gateHeadline(
        input({
          gate: gate({
            conclusion: "action_required",
            enforcedConclusion: "action_required",
            reasons: [
              "required reviewer unavailable (claude) and no fallback configured",
              "maintainer approval required",
            ],
            humanRequired: true,
          }),
          sources: { rules: ["release"], triage: false },
        }),
      ),
    ).toBe(
      "required reviewer unavailable (claude) and no fallback configured; needs maintainer approval (rule release)",
    );
    expect(
      gateHeadline(
        input({
          gate: gate({
            conclusion: "action_required",
            enforcedConclusion: "action_required",
            reasons: [
              "fallback gpt reviewed instead of claude; at L3 this does not satisfy the required review",
            ],
          }),
        }),
      ),
    ).toBe(
      "fallback gpt reviewed instead of claude; at L3 this does not satisfy the required review",
    );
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
