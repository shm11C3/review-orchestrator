import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { matchesAny } from "../src/core/glob.js";
import { loadPolicy, referencedEnv } from "../src/policy/load.js";
import { detectRepository } from "../src/setup/detect.js";
import {
  BUILTIN_POLICY,
  defaultTriage,
  type LlmChoice,
  renderStarterPolicy,
  renderReusableWorkflow,
  renderWorkflow,
  reusableWorkflowRef,
  requiredEnv,
} from "../src/setup/starter.js";

const placeholders = (text: string) =>
  Object.fromEntries(
    referencedEnv(text).map((v) => [v, v.endsWith("_URL") ? "https://x.test" : "x"]),
  );

const render = (self: LlmChoice, coderabbit: boolean) =>
  loadPolicy(
    renderStarterPolicy({
      mode: "shadow",
      triage: "none",
      self,
      coderabbit,
      maintainers: [],
      lockfiles: [],
      bots: [],
    }),
    { SELF_REVIEW_MODEL: "m", SELF_REVIEW_API_KEY: "k", REVIEW_MODEL: "m" },
  ).policy;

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

  it("adds block_on to every strategy that runs the self reviewer, and only then", () => {
    for (const cr of [false, true]) {
      const strategies = Object.values(render("anthropic", cr).strategies);
      for (const s of strategies) {
        if (s?.type === "skip") continue;
        const usesSelf =
          s?.reviewers.includes("self") ||
          ("fallback" in (s ?? {}) && s?.type !== "handoff" && s?.fallback === "self");
        expect(Boolean(s?.block_on)).toBe(Boolean(usesSelf));
      }
      expect(strategies.some((s) => s?.type !== "skip" && s?.block_on)).toBe(true);
    }
    const none = Object.values(render("none", true).strategies);
    expect(none.every((s) => s?.type === "skip" || !s?.block_on)).toBe(true);
  });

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
      oidcVariables: [],
      bedrock: false,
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
      oidcVariables: [],
      bedrock: true,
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

describe("renderWorkflow with Anthropic OIDC", () => {
  const o = { triage: "none", self: "anthropic", anthropicAuth: "oidc" } as const;
  const wf = renderWorkflow("acme/review-orchestrator@v0", o);
  const orchestrate = wf.slice(wf.indexOf("  orchestrate:"), wf.indexOf("  reevaluate:"));
  const reevaluate = wf.slice(wf.indexOf("  reevaluate:"));

  it("gives the token and the federation IDs only to the environment-bound job", () => {
    expect(requiredEnv(o)).toEqual({
      secrets: [],
      variables: [],
      oidcVariables: ["ANTHROPIC_FEDERATION_RULE_ID", "ANTHROPIC_ORGANIZATION_ID"],
      bedrock: false,
      oidc: true,
    });
    expect(orchestrate).toContain("environment: review-orchestrator");
    expect(orchestrate).toContain("id-token: write");
    expect(orchestrate).toContain(
      "ANTHROPIC_FEDERATION_RULE_ID: ${{ vars.ANTHROPIC_FEDERATION_RULE_ID }}",
    );
    expect(orchestrate).toContain(
      "ANTHROPIC_ORGANIZATION_ID: ${{ vars.ANTHROPIC_ORGANIZATION_ID }}",
    );
    expect(orchestrate).not.toContain("configure-aws-credentials");
    expect(reevaluate).not.toContain("id-token");
    expect(reevaluate).not.toContain("environment:");
    expect(reevaluate).not.toContain("ANTHROPIC_");
    expect(wf).not.toContain("ANTHROPIC_API_KEY");
    expect(wf).toContain("docs/anthropic-oidc.md");
  });

  it("lets a manual run check the Claude credential without a pull request number", () => {
    // Protects: the check can be started with workflow_dispatch alone, and every other event
    // passes 'false' so a normal run never turns into a check.
    expect(wf).toContain("check-claude-auth:\n        description:");
    expect(wf).toMatch(/pr-number:\n\s+description: .*\n\s+required: false/);
    expect(wf).toContain("check-claude-auth: ${{ inputs.check-claude-auth || 'false' }}");
    expect(wf).toContain("|| github.run_id }}");
    expect(reevaluate).not.toContain("check-claude-auth: $");
    const key = renderWorkflow("acme/review-orchestrator@v0", {
      triage: "none",
      self: "anthropic",
    });
    expect(key).not.toContain("check-claude-auth");
    expect(key).toContain("required: true");
  });

  it("writes a policy without an API key that still loads", () => {
    const text = renderStarterPolicy({
      mode: "shadow",
      triage: "anthropic",
      self: "anthropic",
      anthropicAuth: "oidc",
      coderabbit: false,
      maintainers: [],
      lockfiles: [],
      bots: [],
    });
    expect(text).not.toContain("api_key_secret");
    expect(loadPolicy(text, placeholders(text)).policy.triage?.adapter).toBe("anthropic");
  });

  it("keeps the API key mode unchanged and supports Bedrock alongside", () => {
    const key = renderWorkflow("acme/review-orchestrator@v0", {
      triage: "none",
      self: "anthropic",
    });
    expect(key).toContain("ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}");
    expect(key).not.toContain("id-token");
    const both = renderWorkflow("acme/review-orchestrator@v0", {
      triage: "bedrock",
      self: "anthropic",
      anthropicAuth: "oidc",
    });
    const job = both.slice(both.indexOf("  orchestrate:"), both.indexOf("  reevaluate:"));
    expect(job).toContain("configure-aws-credentials");
    expect(job).toContain("ANTHROPIC_FEDERATION_RULE_ID");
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

const policyFor = (maintainers: string[], lockfiles: string[] = []) => {
  const text = renderStarterPolicy({
    mode: "shadow",
    triage: "none",
    self: "none",
    coderabbit: false,
    maintainers,
    lockfiles,
    bots: [],
  });
  return loadPolicy(text, placeholders(text)).policy;
};

const levelOf = (policy: ReturnType<typeof policyFor>, path: string) =>
  policy.rules
    .filter((r) => matchesAny(path, r.paths))
    .map((r) => `${r.name}:${r.level}`)
    .toSorted();

describe("universal starter rules", () => {
  it("puts CI, release and signing files at L4 and docs at L0 in a repository with no rules of its own", () => {
    // Protects: a new repository gets meaningful levels from `init` alone.
    const policy = policyFor([]);
    expect(levelOf(policy, ".github/workflows/ci.yml")).toEqual(["ci-and-release:L4"]);
    for (const path of [
      ".goreleaser.yaml",
      "packaging/signing/release.pem",
      "app/macos/App.entitlements",
      ".npmrc",
      "release.config.js",
    ]) {
      expect(levelOf(policy, path)).toEqual(["release-and-signing:L4"]);
    }
    expect(levelOf(policy, ".github/CODEOWNERS")).toEqual(["policy-self:L4"]);
    expect(levelOf(policy, "docs/guide/start.md")).toEqual(["docs:L0"]);
    expect(levelOf(policy, "src/app.ts")).toEqual([]);
  });

  it("recognises common lockfiles anywhere and keeps the lockfile downgrade class even with none detected", () => {
    // Protects: lockfile-only changes are cheap in repositories whose top level has no lockfile (monorepos).
    const policy = policyFor([], []);
    expect(levelOf(policy, "services/api/Cargo.lock")).toEqual(["dependencies:L2"]);
    expect(policy.downgrade?.classes.map((c) => c.name)).toContain("lockfile-update");
  });

  it("requires a maintainer's approval for the L4 rules only when a maintainer is given", () => {
    const withHuman = policyFor(["alice"]);
    expect(withHuman.rules.filter((r) => r.level === "L4").every((r) => r.require_human)).toBe(
      true,
    );
    const without = policyFor([]);
    expect(without.rules.some((r) => r.require_human)).toBe(false);
  });

  it("turns triage on with the chosen LLM unless it is explicitly set, and the built-in policy stays LLM-free", () => {
    // Protects: `init --self anthropic` alone enables triage; zero-config never calls an LLM.
    expect(defaultTriage(undefined, "anthropic")).toBe("anthropic");
    expect(defaultTriage("none", "anthropic")).toBe("none");
    expect(defaultTriage(undefined, "none")).toBe("none");
    expect(loadPolicy(BUILTIN_POLICY, {}).policy.triage).toBeUndefined();
  });
});

describe("generated workflow concurrency", () => {
  // Protects: GitHub cancels a queued run when another enters the same concurrency group,
  // so a review event right after a push must not share the push run's group.
  it("puts review events in their own concurrency group", () => {
    for (const o of [
      { triage: "none", self: "anthropic" },
      { triage: "anthropic", self: "anthropic", anthropicAuth: "oidc" },
    ] as const) {
      const wf = renderWorkflow("shm11C3/review-orchestrator@v0", o as never);
      expect(wf).toContain("github.event_name == 'pull_request_review' && 'review' || 'pr'");
    }
  });
});

describe("renderReusableWorkflow", () => {
  const ref = "acme/review-orchestrator@v0";
  const target = "uses: acme/review-orchestrator/.github/workflows/review.yml@v0";

  it("derives the workflow ref from the action ref", () => {
    expect(reusableWorkflowRef(ref)).toBe(
      "acme/review-orchestrator/.github/workflows/review.yml@v0",
    );
  });

  // Protects: the caller hands the reusable workflow only the secrets the policy needs, not
  // every secret of the repository (`secrets: inherit`), and none at all for OIDC setups; and
  // it grants `statuses: write` so the `review-gate` commit status can be set.
  it("calls the reusable workflow with the events, minimal permissions and an explicit secret mapping", () => {
    const wf = renderReusableWorkflow(ref, { triage: "none", self: "anthropic" });
    expect(wf).toContain(target);
    expect(wf).not.toContain("inherit");
    expect(wf).toContain(
      "    secrets:\n      ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}\n",
    );
    const two = renderReusableWorkflow(ref, { triage: "openai-compatible", self: "anthropic" });
    expect(two).toContain("      TRIAGE_API_KEY: ${{ secrets.TRIAGE_API_KEY }}\n");
    expect(two).toContain("      ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}\n");
    expect(two).not.toContain("REVIEW_API_KEY");
    expect(wf).toContain("issue_comment:");
    expect(wf).toContain("types: [opened, synchronize, reopened, ready_for_review, closed]");
    // The gate is also published as a commit status, which needs this permission.
    expect(wf).toContain("      statuses: write\n");
    expect(wf).not.toContain("id-token");
    expect(wf).not.toContain("with:");
    expect(wf).not.toContain("actions/checkout");
  });

  it("grants OIDC and names the environment only when the policy needs a token", () => {
    const wf = renderReusableWorkflow(ref, {
      triage: "none",
      self: "anthropic",
      anthropicAuth: "oidc",
    });
    expect(wf).toContain("id-token: write");
    expect(wf).toContain("environment: review-orchestrator");
    expect(wf).not.toContain("secrets:");
    expect(wf).not.toContain("inherit");
    expect(wf).toContain("check-claude-auth: ${{ inputs.check-claude-auth || false }}");
    expect(wf).not.toContain("aws-role-arn");
    const bedrock = renderReusableWorkflow(ref, { triage: "none", self: "bedrock" });
    expect(bedrock).toContain("aws-role-arn: ${{ vars.AWS_ROLE_ARN }}");
    expect(bedrock).toContain("aws-region: ${{ vars.AWS_REGION }}");
    expect(bedrock).not.toContain("check-claude-auth");
  });
});
