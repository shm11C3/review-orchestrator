/**
 * Starter files for a repository: a policy and a workflow. Used by `init` and, with no
 * reviewers configured, as the built-in policy the Action falls back to when a
 * repository has no policy file yet.
 */

export type LlmChoice = "none" | "anthropic" | "openai-compatible" | "bedrock";

export interface StarterOptions {
  mode: "shadow" | "enforce";
  /** Model for triage on every PR. */
  triage: LlmChoice;
  /** Model for the `self` reviewer. */
  self: LlmChoice;
  coderabbit: boolean;
  /** GitHub logins whose approval is required for L4 changes. */
  maintainers: string[];
  lockfiles: string[];
  /** Bots allowed to receive evidence-backed downgrades. */
  bots: string[];
}

/** Where the Action is published. Pin it to a commit SHA in real workflows. */
export const DEFAULT_ACTION_REF = "shm11C3/review-orchestrator@v0";

const TRIAGE_PROMPT_EXAMPLE = `  # Tune how the model judges risk here (optional):
  # prompt:
  #   levels:
  #     L3: "high; anything that touches billing."
  #   instructions: |
  #     Changes to retry logic are at least L3.
  #   instructions_path: .github/review-triage.md  # read from the base branch; changing it is L4
`;

/** Bedrock model id for the same model. */
const BEDROCK_MODEL = "anthropic.claude-opus-5-5";

/** Environment the OIDC job runs in; the AWS role trusts only this environment. */
export const OIDC_ENVIRONMENT = "review-orchestrator";

/** Default model for Anthropic triage and review; change it in the policy. */
const ANTHROPIC_MODEL = "claude-opus-5-5";

const q = (items: string[]) => `[${items.map((i) => JSON.stringify(i)).join(", ")}]`;

function llmBlock(choice: Exclude<LlmChoice, "none">, prefix: string, indent: string): string {
  if (choice === "bedrock") {
    return [
      `${indent}adapter: bedrock`,
      `${indent}model: ${BEDROCK_MODEL}`,
      `${indent}# Credentials and region come from the AWS role assumed through GitHub OIDC.`,
    ].join("\n");
  }
  if (choice === "anthropic") {
    return [
      `${indent}adapter: anthropic`,
      `${indent}model: ${ANTHROPIC_MODEL}`,
      `${indent}api_key_secret: ANTHROPIC_API_KEY`,
    ].join("\n");
  }
  return [
    `${indent}adapter: openai-compatible`,
    `${indent}base_url: \${${prefix}_BASE_URL}`,
    `${indent}model: \${${prefix}_MODEL}`,
    `${indent}api_key_secret: ${prefix}_API_KEY`,
  ].join("\n");
}

const review = (r: string, fallback?: string, requireHuman = false) =>
  `{ type: review, reviewers: [${r}]${fallback ? `, fallback: ${fallback}` : ""}${requireHuman ? ", require_human: true" : ""} }`;
const skip = (requireHuman = false) =>
  requireHuman ? "{ type: skip, require_human: true }" : "{ type: skip }";

function strategies(o: StarterOptions): string {
  const self = o.self !== "none";
  const cr = o.coderabbit;
  const human = o.maintainers.length > 0;

  const l1 = self ? review("self") : cr ? review("coderabbit") : skip();
  const l2 =
    self && cr
      ? "{ type: cascade, reviewers: [self, coderabbit], escalate_on: { min_severity: high } }"
      : self
        ? review("self")
        : cr
          ? review("coderabbit")
          : skip();
  const l3 = cr ? review("coderabbit", self ? "self" : undefined) : self ? review("self") : skip();
  const l4 = cr
    ? review("coderabbit", self ? "self" : undefined, human)
    : self
      ? review("self", undefined, human)
      : skip(human);
  return [`  L0: ${skip()}`, `  L1: ${l1}`, `  L2: ${l2}`, `  L3: ${l3}`, `  L4: ${l4}`].join("\n");
}

export function renderStarterPolicy(o: StarterOptions): string {
  const human = o.maintainers.length > 0;
  const requireHuman = human
    ? "    require_human: true"
    : "    # Add a maintainer (init --maintainer <login>) to require approval here.\n    require_human: false";
  const manifests = [
    "**/package.json",
    "**/Cargo.toml",
    "**/go.mod",
    "**/pyproject.toml",
    "**/requirements*.txt",
    "**/Gemfile",
    "**/composer.json",
  ];
  const deps = [...manifests, ...o.lockfiles];

  const reviewers: string[] = [];
  if (o.self !== "none") reviewers.push(`  self:\n${llmBlock(o.self, "REVIEW", "    ")}`);
  if (o.coderabbit) {
    reviewers.push(
      "  coderabbit:\n    adapter: coderabbit\n    trigger: comment\n    budget: { max_per_head: 1, debounce_seconds: 180 }",
    );
  }
  if (human)
    reviewers.push(`  maintainers:\n    adapter: human\n    maintainers: ${q(o.maintainers)}`);

  const classes: string[] = [];
  if (o.lockfiles.length > 0) {
    classes.push(
      "    - name: lockfile-update\n      requires: [lockfile_only]\n      allowed_levels: [L0, L1]\n      stage: shadow",
    );
  }
  classes.push(
    "    - name: rename-only\n      requires: [rename_only]\n      allowed_levels: [L0, L1, L2]\n      stage: shadow",
    "    - name: whitespace\n      requires: [whitespace_only]\n      allowed_levels: [L0, L1, L2]\n      stage: shadow",
    "    - name: tests-small\n      requires: [test_only, small_diff]\n      allowed_levels: [L1, L2]\n      stage: shadow",
  );
  if (o.triage !== "none") {
    classes.push(
      "    # Lowering on the model's judgment alone. Recorded only, to measure it first.\n    - name: llm-judgment\n      requires: []\n      allowed_levels: [L1, L2]\n      stage: shadow",
    );
  }

  return `# review-orchestrator policy. Read from the base branch of every pull request.
# Levels: L0 trivial (CI only) · L1 low · L2 medium · L3 high · L4 critical.
# Per file the strictest matching rule wins; files matching no rule get default_level.
# Edit the rules to match where risk lives in this repository.
version: 1

# shadow: the check is always neutral, nothing is gated, and external reviewers keep
# their own triggers. Switch to enforce once the recorded decisions look right.
mode: ${o.mode}
default_level: L2

paths:
  docs_paths: ["**/*.md", "docs/**"]
  test_paths: ["**/test/**", "**/tests/**", "**/__tests__/**", "**/*.test.*", "**/*.spec.*", "**/*_test.go"]
  lockfiles: ${q(o.lockfiles)}

rules:
  - name: docs
    paths: ["**/*.md", "docs/**"]
    level: L0
  - name: dependencies
    paths: ${q(deps)}
    level: L2
  - name: ci-and-release
    paths: [".github/workflows/**", ".github/actions/**"]
    level: L4
    floor: L4
${requireHuman}
  - name: policy-self
    paths: [".review-policy.yaml"${o.coderabbit ? ', ".coderabbit.yaml", ".coderabbit.yml"' : ""}]
    level: L4
    floor: L4
${requireHuman}
  # Examples to adapt:
  # - name: core
  #   paths: ["src/core/**"]
  #   level: L3
  #   floor: L2
  # - name: auth
  #   paths: ["src/auth/**"]
  #   level: L4
  #   floor: L4

strategies:
${strategies(o)}
${o.triage !== "none" ? `\ntriage:\n${llmBlock(o.triage, "TRIAGE", "  ")}\n${TRIAGE_PROMPT_EXAMPLE}` : ""}
reviewers:${reviewers.length ? `\n${reviewers.join("\n")}` : " {}"}

downgrade:
  max_steps: 1
  authors:
    associations: [OWNER, MEMBER, COLLABORATOR]
    bots: ${q(o.bots)}
  classes:
${classes.join("\n")}
`;
}

/** Secrets and variables the workflow must pass, given the policy's choices. */
export function requiredEnv(o: Pick<StarterOptions, "triage" | "self">): {
  secrets: string[];
  variables: string[];
  /** Amazon Bedrock is used: the workflow assumes an AWS role through GitHub OIDC. */
  oidc: boolean;
} {
  const secrets = new Set<string>();
  const variables = new Set<string>();
  let oidc = false;
  for (const [choice, prefix] of [
    [o.triage, "TRIAGE"],
    [o.self, "REVIEW"],
  ] as const) {
    if (choice === "anthropic") secrets.add("ANTHROPIC_API_KEY");
    if (choice === "openai-compatible") {
      secrets.add(`${prefix}_API_KEY`);
      variables.add(`${prefix}_BASE_URL`);
      variables.add(`${prefix}_MODEL`);
    }
    if (choice === "bedrock") oidc = true;
  }
  // AWS_ROLE_ARN and AWS_REGION are read by the credentials step, not passed to the action.
  return { secrets: [...secrets], variables: [...variables], oidc };
}

const PERMISSIONS = ["contents: read", "pull-requests: write", "checks: write", "issues: write"];

export function renderWorkflow(
  actionRef: string,
  o: Pick<StarterOptions, "triage" | "self">,
): string {
  const { secrets, variables, oidc } = requiredEnv(o);
  const env = [
    ...variables.map((v) => `          ${v}: \${{ vars.${v} }}`),
    ...secrets.map((s) => `          ${s}: \${{ secrets.${s} }}`),
  ];
  const step = (name: string) => `      # Pin this to a commit SHA once you have tried it.
      - name: ${name}
        uses: ${actionRef}
        with:
          github-token: \${{ secrets.GITHUB_TOKEN }}${env.length ? `\n        env:\n${env.join("\n")}` : ""}`;

  const header = `# Generated by \`review-orchestrator init\`.
#
# pull_request_target runs with the base branch's workflow and secrets, so it also works
# for pull requests from forks. That is safe only because nothing from the pull request
# is checked out or executed: the action reads everything through the API.
# Do not add a checkout step of the PR head to this workflow.
name: review-orchestrator

on:
  pull_request_target:
    types: [opened, synchronize, reopened, ready_for_review]
  pull_request_review:
    types: [submitted, dismissed]
  workflow_dispatch:
    inputs:
      pr-number:
        description: Pull request to re-evaluate
        required: true

permissions:
${PERMISSIONS.map((p) => `  ${p}`).join("\n")}

concurrency:
  # One run per PR; a new push cancels the waiting run (this is also the debounce).
  group: review-orchestrator-\${{ github.event.pull_request.number || github.event.inputs.pr-number }}
  cancel-in-progress: true

jobs:`;

  if (!oidc) {
    return `${header}
  orchestrate:
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
${step("Route and gate the pull request")}
`;
  }
  return `${header}
  # Amazon Bedrock through GitHub OIDC. The AWS role trusts only the
  # "${OIDC_ENVIRONMENT}" environment (sub: repo:OWNER/REPO:environment:${OIDC_ENVIRONMENT}).
  # Restrict that environment's deployment branches to the default branch, so only the
  # base-branch workflow can assume the role. See docs/bedrock.md.
  orchestrate:
    if: github.event_name != 'pull_request_review'
    runs-on: ubuntu-latest
    timeout-minutes: 15
    environment: ${OIDC_ENVIRONMENT}
    permissions:
${PERMISSIONS.map((p) => `      ${p}`).join("\n")}
      id-token: write
    steps:
      - name: Assume the AWS role for Amazon Bedrock
        uses: aws-actions/configure-aws-credentials@v6.3.1
        with:
          role-to-assume: \${{ vars.AWS_ROLE_ARN }}
          aws-region: \${{ vars.AWS_REGION }}
${step("Route and gate the pull request")}

  # Review events run from the pull request's merge ref, so they get no AWS role. They
  # re-evaluate the recorded decision; an LLM step they would start is marked unavailable.
  reevaluate:
    if: github.event_name == 'pull_request_review'
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
${step("Re-evaluate after a review")}
`;
}

/** Built-in policy used when a repository has no policy file: labels and a neutral check. */
export const BUILTIN_POLICY = renderStarterPolicy({
  mode: "shadow",
  triage: "none",
  self: "none",
  coderabbit: false,
  maintainers: [],
  lockfiles: [
    "package-lock.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "bun.lock",
    "Cargo.lock",
    "go.sum",
    "poetry.lock",
    "uv.lock",
    "Gemfile.lock",
    "composer.lock",
  ],
  bots: ["dependabot[bot]", "renovate[bot]"],
});
