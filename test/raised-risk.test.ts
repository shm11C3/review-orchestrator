import { describe, expect, it } from "vitest";
import type { Decision } from "../src/core/types.js";
import {
  RAISED_RISK_MARKER,
  renderRaisedRisk,
  syncRaisedRiskComment,
} from "../src/engine/raised-risk.js";
import { FakeGitHub, file, REPO } from "./fakes.js";

const decision = (proposed: "L2" | "L4", head = "abcdef1234567", reasons = ["unsafe FFI"]) =>
  ({
    headSha: head,
    rule: { level: "L2", floor: "L0", matched: ["core"], requireHuman: false, unmatchedFiles: 0 },
    triage: { ok: true, proposedLevel: proposed, reasons },
    resolution: { finalLevel: proposed },
  }) as unknown as Decision;

const ours = (gh: FakeGitHub) =>
  (gh.prs.get(1)?.comments ?? []).filter((c) => c.body.startsWith(RAISED_RISK_MARKER));

describe("raised-risk comment", () => {
  // Protects: a raised level is explained on the pull request with the rule level, the new
  // level and the model's reasons, and model text cannot mention people or inject markup.
  it("states the levels and the reasons, neutralized", () => {
    const body = renderRaisedRisk(decision("L4", "abcdef1234567", ["calls @alice <b>now</b>"]));
    expect(body).toContain("Risk raised to L4 (from L2) for `abcdef1`");
    expect(body).toContain("matched: `core`");
    expect(body).toContain("@​alice");
    expect(body).not.toContain("<b>");
  });

  // Protects: one comment per PR — created on the first raise, updated in place on a new
  // head, and nothing posted when triage never raised the level.
  it("creates, updates in place, and stays silent when never raised", async () => {
    const gh = new FakeGitHub();
    gh.addPr(1, [file("a.ts")]);
    await syncRaisedRiskComment(gh, REPO, 1, decision("L2"), undefined);
    expect(ours(gh)).toHaveLength(0);

    await syncRaisedRiskComment(gh, REPO, 1, decision("L4"), undefined);
    expect(ours(gh)).toHaveLength(1);

    await syncRaisedRiskComment(gh, REPO, 1, decision("L4", "fedcba7654321"), undefined);
    expect(ours(gh)).toHaveLength(1);
    expect(ours(gh)[0]?.body).toContain("`fedcba7`");

    await syncRaisedRiskComment(gh, REPO, 1, decision("L2", "1111111222222"), undefined);
    expect(ours(gh)).toHaveLength(1);
    expect(ours(gh)[0]?.body).toContain("triage no longer raises it");
  });
});
