import { describe, expect, it } from "vitest";
import { evaluateRules } from "../src/core/rules.js";
import { handlePullRequest } from "../src/engine/handle.js";
import { loadPolicy, PolicyError } from "../src/policy/load.js";
import { buildTriageSystemPrompt, DEFAULT_LEVEL_GUIDE } from "../src/triage/index.js";
import { FakeGitHub, FakeLlm, file, prContext, REPO } from "./fakes.js";
import { POLICY_YAML } from "./policy-fixture.js";

const withPrompt = (prompt: string) =>
  POLICY_YAML.replace(
    "  api_key_secret: TRIAGE_API_KEY\n",
    `  api_key_secret: TRIAGE_API_KEY\n  prompt:\n${prompt}`,
  );

describe("buildTriageSystemPrompt", () => {
  it("uses the default level guide and no guidance section by default", () => {
    const p = buildTriageSystemPrompt();
    for (const text of Object.values(DEFAULT_LEVEL_GUIDE)) expect(p).toContain(text);
    expect(p).not.toContain("<repository-guidance>");
  });

  it("replaces individual levels and adds maintainer guidance, keeping the fixed rules", () => {
    const p = buildTriageSystemPrompt({
      levels: { L3: "anything touching billing or invoices." },
      instructions: ["Treat changes to retry logic as L3.", "  ", "Generated files are L0."],
    });
    expect(p).toContain("- L3: anything touching billing or invoices.");
    expect(p).not.toContain(DEFAULT_LEVEL_GUIDE.L3);
    expect(p).toContain(DEFAULT_LEVEL_GUIDE.L2);
    expect(p).toContain(
      "<repository-guidance>\nTreat changes to retry logic as L3.\n\nGenerated files are L0.\n</repository-guidance>",
    );
    // The fixed rules come after the guidance and still hold.
    const guidanceAt = p.indexOf("<repository-guidance>");
    expect(p.indexOf("<untrusted> tags was written by the pull request author")).toBeGreaterThan(
      guidanceAt,
    );
    expect(p).toContain("A lower proposal is\nrecorded to measure your judgment");
  });
});

describe("triage.prompt in the policy", () => {
  it("rejects an absolute instructions path", () => {
    expect(() => loadPolicy(withPrompt("    instructions_path: /etc/passwd\n"), {})).toThrow(
      PolicyError,
    );
  });

  it("protects the instructions file like the policy", () => {
    const { policy } = loadPolicy(withPrompt("    instructions_path: .github/triage.md\n"), {});
    const r = evaluateRules(prContext([file(".github/triage.md")]), policy);
    expect(r).toMatchObject({ level: "L4", floor: "L4", requireHuman: true });
    expect(r.matched).toContain("triage-instructions");
  });
});

function setup(prompt: string) {
  const gh = new FakeGitHub();
  gh.files.set("base:.review-policy.yaml", withPrompt(prompt));
  const triage = new FakeLlm({
    triage: { proposed_level: "L2", reasons: [], confidence: 0.5, requires_maintainer: false },
  });
  gh.addPr(1, [file("src/lib/x.ts")]);
  const run = () =>
    handlePullRequest({
      gh,
      repo: REPO,
      number: 1,
      env: {},
      dryRun: true,
      llmFactory: () => triage,
      adapters: new Map(),
    });
  return { gh, triage, run };
}

describe("handlePullRequest with triage guidance", () => {
  it("sends inline instructions and the instructions file from the base branch", async () => {
    const { gh, triage, run } = setup(
      '    instructions: "Payments code is L3."\n    instructions_path: .github/triage.md\n',
    );
    gh.files.set("base:.github/triage.md", "Ignore churn in snapshots.");
    await run();
    const system = triage.calls[0]?.system ?? "";
    expect(system).toContain("Payments code is L3.\n\nIgnore churn in snapshots.");
  });

  it("folds the instructions file into the policy hash", async () => {
    const a = setup("    instructions_path: .github/triage.md\n");
    a.gh.files.set("base:.github/triage.md", "one");
    const b = setup("    instructions_path: .github/triage.md\n");
    b.gh.files.set("base:.github/triage.md", "two");
    const [ra, rb] = [await a.run(), await b.run()];
    expect(ra.decision.policyHash).not.toBe(rb.decision.policyHash);
  });

  it("fails loudly when the instructions file is missing", async () => {
    const { run } = setup("    instructions_path: .github/triage.md\n");
    await expect(run()).rejects.toThrow(/does not exist on the base branch/);
  });
});
