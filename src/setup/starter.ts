/**
 * Starter files for a repository: a policy and a workflow. Used by `init` and, with no
 * reviewers configured, as the built-in policy the Action falls back to when a
 * repository has no policy file yet.
 */

import { LOCKFILES } from "./detect.js";

export type LlmChoice = "none" | "anthropic" | "openai-compatible" | "bedrock";

/** How the `anthropic` adapter authenticates: an API key secret, or GitHub OIDC federation. */
export type AnthropicAuth = "key" | "oidc";

export interface StarterOptions {
  mode: "shadow" | "enforce";
  /** Model for triage on every PR. */
  triage: LlmChoice;
  /** Model for the `self` reviewer. */
  self: LlmChoice;
  /** Authentication of the `anthropic` adapter; defaults to `key`. */
  anthropicAuth?: AnthropicAuth;
  coderabbit: boolean;
  /** GitHub logins whose approval is required for L4 changes. */
  maintainers: string[];
  lockfiles: string[];
  /** Bots allowed to receive evidence-backed downgrades. */
  bots: string[];
}

/**
 * Files that decide what gets released or who may release it: release tooling, registry
 * credentials, and signing material. They are commonly named, so they work without any
 * repository-specific rules.
 */
export const RELEASE_AND_SIGNING_PATHS = [
  ".goreleaser.yml",
  ".goreleaser.yaml",
  ".releaserc",
  ".releaserc.*",
  "release.config.*",
  ".changeset/config.json",
  ".npmrc",
  ".pypirc",
  "*.pem",
  "*.key",
  "*.p12",
  "*.pfx",
  "*.jks",
  "*.keystore",
  "*.entitlements",
];

/** Workflow and action definitions: whoever edits them controls the repository's automation. */
export const CI_PATHS = [".github/workflows/**", ".github/actions/**"];

/** Files that decide who reviews what. */
const REVIEW_CONFIG_PATHS = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"];

/**
 * Triage decides the level of every file no rule names, so it is on whenever an LLM is
 * chosen. An explicit choice (including `none`) wins.
 */
export function defaultTriage(requested: LlmChoice | undefined, self: LlmChoice): LlmChoice {
  return requested ?? self;
}

/** Where the Action is published. Pin it to a commit SHA in real workflows. */
export const DEFAULT_ACTION_REF = "shm11C3/review-orchestrator@v0";

const TRIAGE_PROMPT_EXAMPLE = `  # Tune how the model judges the review level here (optional):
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

function llmBlock(
  choice: Exclude<LlmChoice, "none">,
  prefix: string,
  indent: string,
  anthropicAuth: AnthropicAuth,
): string {
  if (choice === "bedrock") {
    return [
      `${indent}adapter: bedrock`,
      `${indent}model: ${BEDROCK_MODEL}`,
      `${indent}# Credentials and region come from the AWS role assumed through GitHub OIDC.`,
    ].join("\n");
  }
  if (choice === "anthropic" && anthropicAuth === "oidc") {
    return [
      `${indent}adapter: anthropic`,
      `${indent}model: ${ANTHROPIC_MODEL}`,
      `${indent}# No API key: the job exchanges a GitHub OIDC token (workload identity federation).`,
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

const BLOCK_ON = "block_on: { min_severity: high }";
const review = (r: string, fallback?: string, requireHuman = false, blockOn = false) =>
  `{ type: review, reviewers: [${r}]${fallback ? `, fallback: ${fallback}` : ""}${blockOn ? `, ${BLOCK_ON}` : ""}${requireHuman ? ", require_human: true" : ""} }`;
const skip = (requireHuman = false) =>
  requireHuman ? "{ type: skip, require_human: true }" : "{ type: skip }";

function strategies(o: StarterOptions): string {
  const self = o.self !== "none";
  const cr = o.coderabbit;
  const human = o.maintainers.length > 0;

  // Every strategy that runs the `self` LLM reviewer (as reviewer or fallback) holds the
  // gate on a high or critical finding until a maintainer approves.
  const l1 = self ? review("self", undefined, false, true) : cr ? review("coderabbit") : skip();
  const l2 =
    self && cr
      ? `{ type: cascade, reviewers: [self, coderabbit], escalate_on: { min_severity: high }, ${BLOCK_ON} }`
      : self
        ? review("self", undefined, false, true)
        : cr
          ? review("coderabbit")
          : skip();
  const l3 = cr
    ? review("coderabbit", self ? "self" : undefined, false, self)
    : self
      ? review("self", undefined, false, true)
      : skip();
  const l4 = cr
    ? review("coderabbit", self ? "self" : undefined, human, self)
    : self
      ? review("self", undefined, human, true)
      : skip(human);
  const lines = [`  L0: ${skip()}`, `  L1: ${l1}`, `  L2: ${l2}`, `  L3: ${l3}`, `  L4: ${l4}`];
  if (self)
    lines.unshift(
      "  # block_on: a high or critical finding from the self reviewer needs a maintainer's approval.",
    );
  return lines.join("\n");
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
  // Lockfiles are recognised by name anywhere in the tree, so the common ones are always
  // listed; detection only adds uncommon ones.
  const lockfiles = [...new Set([...o.lockfiles, ...LOCKFILES])];
  const deps = [...manifests, ...lockfiles];

  const reviewers: string[] = [];
  if (o.self !== "none")
    reviewers.push(`  self:\n${llmBlock(o.self, "REVIEW", "    ", o.anthropicAuth ?? "key")}`);
  if (o.coderabbit) {
    reviewers.push(
      "  coderabbit:\n    adapter: coderabbit\n    trigger: comment\n    budget: { max_per_head: 1, debounce_seconds: 180 }",
    );
  }
  if (human)
    reviewers.push(`  maintainers:\n    adapter: human\n    maintainers: ${q(o.maintainers)}`);

  const classes: string[] = [
    "    - name: lockfile-update\n      requires: [lockfile_only]\n      allowed_levels: [L0, L1]\n      stage: shadow",
  ];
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
# The rules below work in any repository (CI, release and signing files, lockfiles, docs);
# add rules for the parts of yours that need more review (init --suggest drafts them from recent PRs).
version: 1

# shadow: the check is always neutral, nothing is gated, and external reviewers keep
# their own triggers. Switch to enforce once the recorded decisions look right.
mode: ${o.mode}
default_level: L2

paths:
  docs_paths: ["**/*.md", "docs/**"]
  test_paths: ["**/test/**", "**/tests/**", "**/__tests__/**", "**/*.test.*", "**/*.spec.*", "**/*_test.go"]
  lockfiles: ${q(lockfiles)}

rules:
  - name: docs
    paths: ["**/*.md", "docs/**"]
    level: L0
  - name: dependencies
    paths: ${q(deps)}
    level: L2
  - name: ci-and-release
    paths: ${q(CI_PATHS)}
    level: L4
    floor: L4
${requireHuman}
  - name: release-and-signing
    paths: ${q(RELEASE_AND_SIGNING_PATHS)}
    level: L4
    floor: L4
${requireHuman}
  - name: policy-self
    paths: ${q([".review-policy.yaml", ...(o.coderabbit ? [".coderabbit.yaml", ".coderabbit.yml"] : []), ...REVIEW_CONFIG_PATHS])}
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
${o.triage !== "none" ? `\ntriage:\n${llmBlock(o.triage, "TRIAGE", "  ", o.anthropicAuth ?? "key")}\n${TRIAGE_PROMPT_EXAMPLE}` : ""}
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

/** Variables of the Claude Console federation rule; IDs, not secrets. */
const ANTHROPIC_OIDC_VARIABLES = ["ANTHROPIC_FEDERATION_RULE_ID", "ANTHROPIC_ORGANIZATION_ID"];

/** Secrets and variables the workflow must pass, given the policy's choices. */
export function requiredEnv(o: Pick<StarterOptions, "triage" | "self" | "anthropicAuth">): {
  secrets: string[];
  variables: string[];
  /** Variables passed only to the job that gets an OIDC token (Anthropic federation). */
  oidcVariables: string[];
  /** Amazon Bedrock is used: the workflow assumes an AWS role through GitHub OIDC. */
  bedrock: boolean;
  /** The workflow has a job with `id-token: write` (Amazon Bedrock or Anthropic OIDC). */
  oidc: boolean;
} {
  const secrets = new Set<string>();
  const variables = new Set<string>();
  const oidcVariables = new Set<string>();
  let bedrock = false;
  let anthropicOidc = false;
  for (const [choice, prefix] of [
    [o.triage, "TRIAGE"],
    [o.self, "REVIEW"],
  ] as const) {
    if (choice === "anthropic") {
      if (o.anthropicAuth === "oidc") {
        anthropicOidc = true;
        for (const v of ANTHROPIC_OIDC_VARIABLES) oidcVariables.add(v);
      } else {
        secrets.add("ANTHROPIC_API_KEY");
      }
    }
    if (choice === "openai-compatible") {
      secrets.add(`${prefix}_API_KEY`);
      variables.add(`${prefix}_BASE_URL`);
      variables.add(`${prefix}_MODEL`);
    }
    if (choice === "bedrock") bedrock = true;
  }
  // AWS_ROLE_ARN and AWS_REGION are read by the credentials step, not passed to the action.
  return {
    secrets: [...secrets],
    variables: [...variables],
    oidcVariables: [...oidcVariables],
    bedrock,
    oidc: bedrock || anthropicOidc,
  };
}

const PERMISSIONS = [
  "contents: read",
  "pull-requests: write",
  "checks: write",
  "issues: write",
  "statuses: write",
];

/** The full two-job workflow (`init --workflow standalone`), for setups that call the action directly. */
export function renderWorkflow(
  actionRef: string,
  o: Pick<StarterOptions, "triage" | "self" | "anthropicAuth">,
): string {
  const { secrets, variables, oidcVariables, bedrock, oidc } = requiredEnv(o);
  const envLines = (vars: string[]) => [
    ...vars.map((v) => `          ${v}: \${{ vars.${v} }}`),
    ...secrets.map((s) => `          ${s}: \${{ secrets.${s} }}`),
  ];
  const anthropicOidc = oidcVariables.length > 0;
  const step = (name: string, withOidc: boolean) => {
    // ANTHROPIC_WORKSPACE_ID is optional: empty unless the rule spans several workspaces.
    const env = envLines(
      withOidc
        ? [
            ...variables,
            ...oidcVariables,
            ...(oidcVariables.length ? ["ANTHROPIC_WORKSPACE_ID"] : []),
          ]
        : variables,
    );
    return `      # Pin this to a commit SHA once you have tried it.
      - name: ${name}
        uses: ${actionRef}
        with:
          github-token: \${{ secrets.GITHUB_TOKEN }}${withOidc && anthropicOidc ? "\n          # 'false' for every event but a manual run that ticks the check.\n          check-claude-auth: ${{ inputs.check-claude-auth || 'false' }}" : ""}${env.length ? `\n        env:\n${env.join("\n")}` : ""}`;
  };

  const dispatchInputs = anthropicOidc
    ? `      pr-number:
        description: Pull request to re-evaluate (not needed with check-claude-auth)
        required: false
      check-claude-auth:
        description: Verify the Claude credential and log the OIDC claims, instead of handling a pull request
        type: boolean
        default: false`
    : `      pr-number:
        description: Pull request to re-evaluate
        required: true`;
  const header = `# Generated by \`review-orchestrator init\`.
#
# pull_request_target runs with the base branch's workflow and secrets, so it also works
# for pull requests from forks. That is safe only because nothing from the pull request
# is checked out or executed: the action reads everything through the API.
# Do not add a checkout step of the PR head to this workflow.
name: review-orchestrator

on:
  pull_request_target:
    types: [opened, synchronize, reopened, ready_for_review, closed]
  pull_request_review:
    types: [submitted, dismissed]
  workflow_dispatch:
    inputs:
${dispatchInputs}

permissions:
${PERMISSIONS.map((p) => `  ${p}`).join("\n")}

concurrency:
  # One run per PR and event kind; a new push cancels the waiting run (this is also the
  # debounce). Review events have their own group: GitHub cancels a queued run when another
  # enters the same group, so a review right after a push would cancel the push run.
  group: review-orchestrator-\${{ github.event_name == 'pull_request_review' && 'review' || 'pr' }}-\${{ github.event.pull_request.number || github.event.inputs.pr-number${anthropicOidc ? " || github.run_id" : ""} }}
  # Review events queue instead: a cancelled run stays on the PR as a failed check.
  cancel-in-progress: \${{ github.event_name != 'pull_request_review' }}

jobs:`;

  if (!oidc) {
    return `${header}
  orchestrate:
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
${step("Route and gate the pull request", false)}
`;
  }
  const trust = [
    bedrock ? `Amazon Bedrock: the AWS role trusts only the "${OIDC_ENVIRONMENT}" environment` : "",
    oidcVariables.length
      ? `Claude API: the Claude Console federation rule trusts only the "${OIDC_ENVIRONMENT}" environment`
      : "",
  ].filter(Boolean);
  const docs = [
    bedrock ? "docs/bedrock.md" : "",
    oidcVariables.length ? "docs/anthropic-oidc.md" : "",
  ]
    .filter(Boolean)
    .join(" and ");
  const awsStep = bedrock
    ? `      - name: Assume the AWS role for Amazon Bedrock
        uses: aws-actions/configure-aws-credentials@v6.3.1
        with:
          role-to-assume: \${{ vars.AWS_ROLE_ARN }}
          aws-region: \${{ vars.AWS_REGION }}
`
    : "";
  return `${header}
  # GitHub OIDC. ${trust.join("; ")}
  # (sub: repo:OWNER/REPO:environment:${OIDC_ENVIRONMENT}).
  # Restrict that environment's deployment branches to the default branch, so only the
  # base-branch workflow can get a token. See ${docs}.
  orchestrate:
    if: github.event_name != 'pull_request_review'
    runs-on: ubuntu-latest
    timeout-minutes: 15
    environment: ${OIDC_ENVIRONMENT}
    permissions:
${PERMISSIONS.map((p) => `      ${p}`).join("\n")}
      id-token: write
    steps:
${awsStep}${step("Route and gate the pull request", true)}

  # Review events run from the pull request's merge ref, so they get no OIDC token. They
  # only advance the decision the pull request run recorded for the head; they never decide.
  # An LLM step they would start waits for a push or a workflow_dispatch run.
  reevaluate:
    if: github.event_name == 'pull_request_review'
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
${step("Re-evaluate after a review", false)}
`;
}

/** Path of the reusable workflow in this repository. */
const REUSABLE_WORKFLOW_PATH = ".github/workflows/review.yml";

/**
 * The reusable workflow that goes with an action reference: `owner/repo@ref` becomes
 * `owner/repo/.github/workflows/review.yml@ref`, so the workflow and the action it runs
 * come from the same ref.
 */
export function reusableWorkflowRef(actionRef: string): string {
  const at = actionRef.lastIndexOf("@");
  if (at < 0) return `${actionRef}/${REUSABLE_WORKFLOW_PATH}`;
  return `${actionRef.slice(0, at)}/${REUSABLE_WORKFLOW_PATH}${actionRef.slice(at)}`;
}

/**
 * The workflow `init` writes by default: the triggers, the permissions the repository
 * grants, and one job that calls the reusable workflow. Everything else (concurrency,
 * fork guards, comment filters, the OIDC job layout) lives in review.yml and changes with
 * the release the caller pins.
 */
export function renderReusableWorkflow(
  actionRef: string,
  o: Pick<StarterOptions, "triage" | "self" | "anthropicAuth">,
): string {
  const { secrets, bedrock, oidc, oidcVariables } = requiredEnv(o);
  const anthropicOidc = oidcVariables.length > 0;
  const inputs: string[] = [];
  if (oidc) inputs.push(`      environment: ${OIDC_ENVIRONMENT}`);
  if (bedrock) {
    inputs.push("      aws-role-arn: ${{ vars.AWS_ROLE_ARN }}");
    inputs.push("      aws-region: ${{ vars.AWS_REGION }}");
  }
  if (anthropicOidc)
    inputs.push("      check-claude-auth: ${{ inputs.check-claude-auth || false }}");
  const trust = [
    bedrock ? "the AWS role" : "",
    anthropicOidc ? "the Claude Console federation rule" : "",
  ]
    .filter(Boolean)
    .join(" and ");
  const dispatch = anthropicOidc
    ? `      pr-number:
        description: Pull request to re-evaluate (not needed with check-claude-auth)
        required: false
      check-claude-auth:
        description: Verify the Claude credential and log the OIDC claims, instead of handling a pull request
        type: boolean
        default: false`
    : `      pr-number:
        description: Pull request to re-evaluate
        required: true`;
  return `# Generated by \`review-orchestrator init\`.
#
# pull_request_target runs with the base branch's workflow and secrets, so it also works
# for pull requests from forks. That is safe only because nothing from the pull request
# is checked out or executed: the action reads everything through the API.
# Do not add a checkout step of the PR head to this workflow.
#
# The jobs, concurrency groups, fork guards and comment filters are in the reusable
# workflow, so they update with the version you pin. Pin it to a commit SHA once you have
# tried it.${oidc ? `\n#\n# \`environment\` gives the job a GitHub OIDC token; ${trust} trusts only\n# that environment (sub: repo:OWNER/REPO:environment:${OIDC_ENVIRONMENT}). Limit its deployment\n# branches to the default branch.` : ""}
name: review-orchestrator

on:
  pull_request_target:
    types: [opened, synchronize, reopened, ready_for_review, closed]
  pull_request_review:
    types: [submitted, dismissed]
  issue_comment:
    types: [created, edited]
  workflow_dispatch:
    inputs:
${dispatch}

jobs:
  review:
    uses: ${reusableWorkflowRef(actionRef)}
    permissions:
${PERMISSIONS.map((p) => `      ${p}`).join("\n")}${oidc ? "\n      id-token: write" : ""}${inputs.length ? `\n    with:\n${inputs.join("\n")}` : ""}${secrets.length ? `\n    secrets:\n${secrets.map((n) => `      ${n}: \${{ secrets.${n} }}`).join("\n")}` : ""}
`;
}

/** Built-in policy used when a repository has no policy file: labels and a neutral check. */
export const BUILTIN_POLICY = renderStarterPolicy({
  mode: "shadow",
  triage: "none",
  self: "none",
  coderabbit: false,
  maintainers: [],
  lockfiles: LOCKFILES,
  bots: ["dependabot[bot]", "renovate[bot]"],
});
