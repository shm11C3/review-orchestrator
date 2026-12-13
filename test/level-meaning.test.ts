import { describe, expect, it } from "vitest";
import { renderSummary } from "../src/core/decision.js";
import { handlePullRequest } from "../src/engine/handle.js";
import { DEFAULT_LEVEL_GUIDE } from "../src/triage/index.js";
import { FakeGitHub, FakeLlm, file, REPO } from "./fakes.js";

const policy = (levels = "") => `
version: 1
default_level: L2
strategies:
  L0: { type: skip }
  L1: { type: skip }
  L2: { type: skip }
  L3: { type: skip }
  L4: { type: skip }
triage:
  adapter: openai-compatible
  base_url: https://llm.example.test/v1
  model: tiny
  api_key_secret: TRIAGE_API_KEY
${levels}`;

function run(yaml: string) {
  const gh = new FakeGitHub();
  gh.files.set("base:.review-policy.yaml", yaml);
  gh.addPr(1, [file("src/lib/x.ts")]);
  const llm = new FakeLlm({
    triage: {
      proposed_level: "L2",
      reasons: ["logic"],
      confidence: 0.8,
      requires_maintainer: false,
    },
  });
  return handlePullRequest({
    gh,
    repo: REPO,
    number: 1,
    env: {},
    dryRun: true,
    llmFactory: () => llm,
    adapters: new Map(),
  });
}

describe("the review level's meaning in the check run", () => {
  // Protects: a reader who does not know the numbers sees what the level means in this repository.
  it("shows the policy's description of the final level under the heading", async () => {
    const r = await run(
      policy("  prompt:\n    levels:\n      L2: one design decision | a maintainer reads it\n"),
    );
    const summary = renderSummary(r.decision);
    expect(summary).toContain(
      "### Review level L2 (shadow mode)\n\n> one design decision &#124; a maintainer reads it\n",
    );
  });

  // Protects: repositories that keep the built-in levels still get a meaning, not a bare number.
  it("falls back to the built-in description", async () => {
    const r = await run(policy());
    expect(renderSummary(r.decision)).toContain(`> ${DEFAULT_LEVEL_GUIDE.L2}`);
  });

  // Protects: decisions recorded before the field existed still render.
  it("omits the line when the decision has no meaning", async () => {
    const r = await run(policy());
    const { levelMeaning: _, ...old } = r.decision;
    expect(renderSummary(old)).toMatch(/^### Review level L2 \(shadow mode\)\n\n\|/);
  });
});
