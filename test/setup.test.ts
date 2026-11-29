import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadPolicy, referencedEnv } from "../src/policy/load.js";
import { detectRepository } from "../src/setup/detect.js";
import {
  BUILTIN_POLICY,
  type LlmChoice,
  renderStarterPolicy,
  renderWorkflow,
  requiredEnv,
} from "../src/setup/starter.js";

const placeholders = (text: string) =>
  Object.fromEntries(
    referencedEnv(text).map((v) => [v, v.endsWith("_URL") ? "https://x.test" : "x"]),
  );

describe("renderStarterPolicy", () => {
  const llm: LlmChoice[] = ["none", "anthropic", "openai-compatible", "bedrock"];
  for (const triage of llm) {
    for (const self of llm) {
      for (const coderabbit of [false, true]) {
        for (const maintainers of [[], ["alice"]]) {
          it(`is valid for triage=${triage} self=${self} coderabbit=${coderabbit} maintainers=${maintainers.length}`, () => {
            const text = renderStarterPolicy({
              mode: "shadow",
              triage,
              self,
              coderabbit,
              maintainers,
              lockfiles: ["package-lock.json"],
              bots: ["dependabot[bot]"],
            });
            const { policy } = loadPolicy(text, placeholders(text));
            expect(policy.mode).toBe("shadow");
            expect(Boolean(policy.triage)).toBe(triage !== "none");
          });
        }
      }
    }
  }

  it("the built-in policy is valid, uses no reviewers and gates nothing", () => {
    const { policy } = loadPolicy(BUILTIN_POLICY, {});
    expect(policy.mode).toBe("shadow");
    expect(Object.keys(policy.reviewers)).toEqual([]);
    expect(Object.values(policy.strategies).every((s) => s?.type === "skip")).toBe(true);
  });
});

describe("renderWorkflow", () => {
  it("passes exactly the secrets and variables the policy needs", () => {
    const o = { triage: "openai-compatible", self: "anthropic" } as const;
    const wf = renderWorkflow("acme/review-orchestrator@v0", o);
    expect(requiredEnv(o)).toEqual({
      secrets: ["TRIAGE_API_KEY", "ANTHROPIC_API_KEY"],
      variables: ["TRIAGE_BASE_URL", "TRIAGE_MODEL"],
      oidc: false,
    });
    expect(wf).toContain("uses: acme/review-orchestrator@v0");
    expect(wf).toContain("ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}");
    expect(wf).toContain("TRIAGE_MODEL: ${{ vars.TRIAGE_MODEL }}");
    expect(wf).not.toContain("actions/checkout");
  });
});

describe("renderWorkflow with Amazon Bedrock", () => {
  const wf = renderWorkflow("acme/review-orchestrator@v0", { triage: "none", self: "bedrock" });

  it("assumes the AWS role only in the environment-bound job, never on review events", () => {
    expect(requiredEnv({ triage: "bedrock", self: "none" })).toEqual({
      secrets: [],
      variables: [],
      oidc: true,
    });
    const orchestrate = wf.slice(wf.indexOf("  orchestrate:"), wf.indexOf("  reevaluate:"));
    const reevaluate = wf.slice(wf.indexOf("  reevaluate:"));
    expect(orchestrate).toContain("if: github.event_name != 'pull_request_review'");
    expect(orchestrate).toContain("environment: review-orchestrator");
    expect(orchestrate).toContain("id-token: write");
    expect(orchestrate).toContain("aws-actions/configure-aws-credentials@");
    expect(reevaluate).toContain("if: github.event_name == 'pull_request_review'");
    expect(reevaluate).not.toContain("id-token");
    expect(reevaluate).not.toContain("configure-aws-credentials");
    expect(wf).not.toContain("actions/checkout");
  });
});

describe("detectRepository", () => {
  it("finds lockfiles, CodeRabbit and dependency bots", () => {
    const dir = mkdtempSync(join(tmpdir(), "ro-"));
    writeFileSync(join(dir, "pnpm-lock.yaml"), "");
    writeFileSync(join(dir, ".coderabbit.yaml"), "");
    writeFileSync(join(dir, "renovate.json"), "{}");
    mkdirSync(join(dir, ".github"));
    writeFileSync(join(dir, ".github/dependabot.yml"), "");
    expect(detectRepository(dir)).toEqual({
      lockfiles: ["pnpm-lock.yaml"],
      coderabbit: true,
      bots: ["dependabot[bot]", "renovate[bot]"],
      hasPolicy: false,
      hasWorkflow: false,
    });
  });
});
