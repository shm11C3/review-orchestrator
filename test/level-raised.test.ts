import { describe, expect, it } from "vitest";
import type { Decision } from "../src/core/types.js";
import {
  LEVEL_RAISED_MARKER,
  renderLevelRaised,
  syncLevelRaisedComment,
} from "../src/engine/level-raised.js";
import { FakeGitHub, file, REPO } from "./fakes.js";

const decision = (
  proposed: "L2" | "L4",
  head = "abcdef1234567",
  reasons = ["unsafe FFI"],
  finalLevel: string = proposed,
) =>
  ({
    headSha: head,
    rule: { level: "L2", floor: "L0", matched: ["core"], requireHuman: false, unmatchedFiles: 0 },
    triage: { ok: true, proposedLevel: proposed, reasons },
    resolution: { finalLevel },
  }) as unknown as Decision;

const ours = (gh: FakeGitHub) =>
  (gh.prs.get(1)?.comments ?? []).filter((c) => c.body.startsWith(LEVEL_RAISED_MARKER));

describe("level-raised comment", () => {
  // Protects: a raised level is explained on the pull request with the rule level, the new
  // level and the model's reasons, and model text cannot mention people or inject markup.
  it("states the levels and the reasons, neutralized", () => {
    const body = renderLevelRaised(decision("L4", "abcdef1234567", ["calls @alice <b>now</b>"]));
    expect(body).toContain("Review level raised to L4 (from L2) for `abcdef1`");
    expect(body).toContain("matched: `core`");
    expect(body).toContain("@​alice");
    expect(body).not.toContain("<b>");
  });

  // Protects: model text cannot render links or images (Markdown), not only HTML.
  it("escapes Markdown so links and images in reasons render as plain text", () => {
    const body = renderLevelRaised(
      decision("L4", "abcdef1234567", ["see ![x](https://e.x/i.png) and [y](https://e.x)"]),
    );
    expect(body).not.toContain("![x](");
    expect(body).not.toContain("[y](");
    expect(body).toContain("\\!\\[x\\]\\(https://e\\.x/i\\.png\\)");
  });

  // Protects: when a later head is lowered by a downgrade class, the note does not claim
  // the path rules set that level.
  it("attributes a downgraded level to the downgrade rules, not the path rules", () => {
    const body = renderLevelRaised(decision("L2", "1111111222222", [], "L1"));
    expect(body).toContain("**L1**");
    expect(body).toContain("the path rules gave L2, and the policy's downgrade rules set it to L1");
  });

  // Protects: one comment per PR — created on the first raise, updated in place on a new
  // head, and nothing posted when triage never raised the level.
  it("creates, updates in place, and stays silent when never raised", async () => {
    const gh = new FakeGitHub();
    gh.addPr(1, [file("a.ts")]);
    await syncLevelRaisedComment(gh, REPO, 1, decision("L2"), undefined);
    expect(ours(gh)).toHaveLength(0);

    await syncLevelRaisedComment(gh, REPO, 1, decision("L4"), undefined);
    expect(ours(gh)).toHaveLength(1);

    await syncLevelRaisedComment(gh, REPO, 1, decision("L4", "fedcba7654321"), undefined);
    expect(ours(gh)).toHaveLength(1);
    expect(ours(gh)[0]?.body).toContain("`fedcba7`");

    await syncLevelRaisedComment(gh, REPO, 1, decision("L2", "1111111222222"), undefined);
    expect(ours(gh)).toHaveLength(1);
    expect(ours(gh)[0]?.body).toContain("triage no longer raises it");
  });
});
