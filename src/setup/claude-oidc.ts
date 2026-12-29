/**
 * `setup-claude-oidc`: the GitHub environment and the Anthropic federation rule that
 * docs/anthropic-oidc.md describes, created through the two APIs. The decisions (what the
 * rule says, what the environment allows) are pure; the two API clients are injected.
 */
import type { RepoRef } from "../github/port.js";

export const GITHUB_OIDC_ISSUER = "https://token.actions.githubusercontent.com";
export const OIDC_SCOPE = "workspace:developer";
export const TOKEN_LIFETIME_SECONDS = 600;
export const WORKFLOW_FILE = "review-orchestrator.yml";
export const RULE_VARIABLE = "ANTHROPIC_FEDERATION_RULE_ID";
export const ORG_VARIABLE = "ANTHROPIC_ORGANIZATION_ID";

export interface RepoFacts {
  /** GitHub's canonical spelling, as it appears in OIDC token claims. */
  owner: string;
  name: string;
  ownerId: number;
  repoId: number;
  defaultBranch: string;
  /** The `sub` of its OIDC tokens names the owner and repository IDs (see subjectHasIds). */
  subjectHasIds: boolean;
}

export interface SetupInput {
  repo: RepoRef;
  environment: string;
  /** The only branch the environment (and the workflow_ref condition) allows. */
  branch: string;
  ownerId: number;
  repoId: number;
  subjectHasIds: boolean;
  /** Pin the rule to the workflow file with a CEL condition. */
  pinWorkflow: boolean;
}

export interface RuleSpec {
  name: string;
  serviceAccountName: string;
  issuerUrl: string;
  subject: string;
  claims: Record<string, string>;
  condition: string | null;
  oauthScope: string;
  tokenLifetimeSeconds: number;
}

const SAFE_NAME = /^[A-Za-z0-9_.-]+$/;
const SAFE_BRANCH = /^[A-Za-z0-9_./-]+$/;

/** Repositories created from this day on get the ID-based `sub`; so do later renames. */
const ID_SUBJECT_SINCE = Date.parse("2026-07-15T00:00:00Z");

/**
 * Whether GitHub issues `repo:owner@id/repo@id:...` instead of `repo:owner/repo:...`. The
 * federation rule matches the subject exactly, so the wrong form rejects every token.
 * GitHub's own preview of the prefix decides; the creation date is the fallback when it
 * cannot be read. (`use_immutable_subject` is only the opt-in: it is false for a
 * repository that has the ID form by default.)
 */
export function subjectHasIds(prefix: string | null, createdAt: string | null): boolean {
  if (prefix) return /^repo:[^/@]+@\d+\/[^/@]+@\d+$/.test(prefix);
  return createdAt !== null && Date.parse(createdAt) >= ID_SUBJECT_SINCE;
}

/** Values go into a CEL string and a subject; refuse anything that could break out of them. */
export function validateSetupInput(i: SetupInput): void {
  for (const [what, value] of [
    ["owner", i.repo.owner],
    ["repository", i.repo.repo],
    ["environment", i.environment],
  ] as const) {
    if (!SAFE_NAME.test(value)) throw new Error(`unsupported characters in the ${what} name`);
  }
  if (!SAFE_BRANCH.test(i.branch)) throw new Error("unsupported characters in the branch name");
}

/** A slug for Anthropic names: lowercase letters, digits and hyphens. */
export function slug(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}

/** The federation rule of docs/anthropic-oidc.md step 2, for one repository. */
export function buildRuleSpec(i: SetupInput): RuleSpec {
  validateSetupInput(i);
  const { owner, repo } = i.repo;
  // The repository ID keeps names unique: repositories whose names differ only in
  // punctuation (my.repo, my-repo) or past the length limit would otherwise share a rule.
  const base = `${slug(`review-orchestrator-${owner}-${repo}`).slice(0, 48)}-${i.repoId}`;
  return {
    name: base,
    serviceAccountName: base,
    issuerUrl: GITHUB_OIDC_ISSUER,
    // No trailing `*`: Anthropic matches the subject exactly, so only this environment.
    subject: i.subjectHasIds
      ? `repo:${owner}@${i.ownerId}/${repo}@${i.repoId}:environment:${i.environment}`
      : `repo:${owner}/${repo}:environment:${i.environment}`,
    // The IDs stop a renamed or deleted owner or repository, registered again by someone
    // else, from satisfying the name-based claims.
    claims: {
      repository_owner: owner,
      repository: `${owner}/${repo}`,
      repository_owner_id: String(i.ownerId),
      repository_id: String(i.repoId),
    },
    condition: i.pinWorkflow
      ? `claims.workflow_ref == "${owner}/${repo}/.github/workflows/${WORKFLOW_FILE}@refs/heads/${i.branch}"`
      : null,
    oauthScope: OIDC_SCOPE,
    tokenLifetimeSeconds: TOKEN_LIFETIME_SECONDS,
  };
}

/** The rule as text: the Console values, and part of the dry-run output. */
export function renderRulePlan(rule: RuleSpec, workspace: string | null): string {
  return [
    `Claude federation rule "${rule.name}" (create, or update if it exists)`,
    `  issuer              ${rule.issuerUrl} (created as "github-actions" if the organization has none)`,
    `  subject (exact)     ${rule.subject}`,
    ...Object.entries(rule.claims).map(([k, v]) => `  claim ${k.padEnd(14)} ${v}`),
    `  CEL condition       ${rule.condition ?? "(none)"}`,
    "  audience            (default, https://api.anthropic.com)",
    `  scope               ${rule.oauthScope}`,
    `  token lifetime      ${rule.tokenLifetimeSeconds} seconds`,
    `  workspace           ${workspace ?? "(the only workspace of the organization, or pass --workspace <id>)"}`,
    `  service account     ${rule.serviceAccountName} (developer role; created if missing)`,
  ].join("\n");
}

/** What would be created, as text: the dry-run output. */
export function renderPlan(i: SetupInput, rule: RuleSpec, workspace: string | null): string {
  return [
    `GitHub: ${i.repo.owner}/${i.repo.repo} (default branch ${i.branch})`,
    `  environment ${i.environment}: deployment branches limited to ${i.branch} (selected branches; other branch policies are removed)`,
    `  environment variable ${RULE_VARIABLE}: the id of the rule below`,
    `  environment variable ${ORG_VARIABLE}: the id of your organization`,
    "",
    renderRulePlan(rule, workspace),
    "",
    "Nothing was changed. Run again with --apply to do this.",
  ].join("\n");
}

export interface BranchPolicy {
  id: number;
  name: string;
  type: string;
}

export interface GitHubSetupPort {
  getRepository(r: RepoRef): Promise<RepoFacts>;
  /** Creates the environment, or switches an existing one to selected branches. */
  ensureEnvironment(r: RepoRef, environment: string): Promise<"created" | "updated" | "unchanged">;
  listBranchPolicies(r: RepoRef, environment: string): Promise<BranchPolicy[]>;
  createBranchPolicy(r: RepoRef, environment: string, branch: string): Promise<void>;
  deleteBranchPolicy(r: RepoRef, environment: string, id: number): Promise<void>;
  setVariable(
    r: RepoRef,
    environment: string,
    name: string,
    value: string,
  ): Promise<"created" | "updated">;
}

export interface AnthropicAdminPort {
  organizationId(): Promise<string>;
  listWorkspaces(): Promise<{ id: string; name: string }[]>;
  ensureIssuer(url: string, name: string): Promise<{ id: string; created: boolean }>;
  ensureServiceAccount(name: string): Promise<{ id: string; created: boolean }>;
  addServiceAccountToWorkspace(serviceAccountId: string, workspaceId: string): Promise<void>;
  /** Whether the service account is a member (explicit or implicit) of the workspace. */
  isServiceAccountInWorkspace(serviceAccountId: string, workspaceId: string): Promise<boolean>;
  upsertRule(args: {
    spec: RuleSpec;
    issuerId: string;
    serviceAccountId: string;
    workspaceId: string;
  }): Promise<{ id: string; created: boolean }>;
}

/** The one workspace the rule covers: the requested one, or the organization's only one. */
export async function resolveWorkspace(
  api: Pick<AnthropicAdminPort, "listWorkspaces">,
  requested: string | undefined,
): Promise<string> {
  if (requested) return requested;
  const all = await api.listWorkspaces();
  if (all.length === 1 && all[0]) return all[0].id;
  const choices = all.map((w) => `${w.id} (${w.name})`).join(", ") || "none found";
  throw new Error(
    `the organization has ${all.length} workspaces; pass --workspace <id> to choose the one for reviews (${choices})`,
  );
}

/** Makes the environment allow only `branch`, removing any other deployment branch policy. */
export async function restrictEnvironment(
  gh: GitHubSetupPort,
  i: SetupInput,
  log: (m: string) => void,
): Promise<void> {
  const state = await gh.ensureEnvironment(i.repo, i.environment);
  log(`environment ${i.environment}: ${state}`);
  const policies = await gh.listBranchPolicies(i.repo, i.environment);
  const wanted = policies.find((p) => p.type === "branch" && p.name === i.branch);
  for (const p of policies) {
    if (p === wanted) continue;
    await gh.deleteBranchPolicy(i.repo, i.environment, p.id);
    log(`environment ${i.environment}: removed deployment branch policy ${p.name}`);
  }
  if (!wanted) {
    await gh.createBranchPolicy(i.repo, i.environment, i.branch);
    log(`environment ${i.environment}: deployment branches limited to ${i.branch}`);
  }
}

/** What the Console would need, when the rule could not be created through the API. */
export function consoleInstructions(
  i: SetupInput,
  rule: RuleSpec,
  workspace: string | null,
): string {
  return [
    "Create the rule by hand in the Claude Console (platform.claude.com/keys/workload-identity,",
    '"Connect workload", "GitHub Actions", advanced match options) with these values, then set',
    `${RULE_VARIABLE} and ${ORG_VARIABLE} in the environment ${i.environment}.`,
    "See docs/anthropic-oidc.md.",
    "",
    renderRulePlan(rule, workspace),
  ].join("\n");
}

export interface SetupResult {
  ruleId: string;
  organizationId: string;
  workspaceId: string;
}

/**
 * Applies the setup. GitHub first (the environment must exist and be restricted before any
 * run could create it unrestricted), then the Claude rule, then the variables that need the
 * rule's id. A failure on the Claude side leaves the GitHub environment in place and says what
 * remains.
 */
export async function applySetup(
  input: SetupInput,
  requestedWorkspace: string | undefined,
  gh: GitHubSetupPort,
  anthropic: AnthropicAdminPort,
  log: (m: string) => void,
): Promise<SetupResult> {
  const rule = buildRuleSpec(input);
  await restrictEnvironment(gh, input, log);

  let saved: { id: string; created: boolean };
  let organizationId: string;
  let workspaceId: string;
  // Named in the failure: Anthropic's error does not say which request it answers.
  let step = "reading the organization";
  try {
    organizationId = await anthropic.organizationId();
    step = "listing the workspaces";
    workspaceId = await resolveWorkspace(anthropic, requestedWorkspace);
    step = "finding or creating the GitHub issuer";
    const issuer = await anthropic.ensureIssuer(rule.issuerUrl, "github-actions");
    log(`issuer ${issuer.id}: ${issuer.created ? "created" : "found"}`);
    step = "finding or creating the service account";
    const account = await anthropic.ensureServiceAccount(rule.serviceAccountName);
    log(`service account ${account.id}: ${account.created ? "created" : "found"}`);
    step = "adding the service account to the workspace";
    try {
      await anthropic.addServiceAccountToWorkspace(account.id, workspaceId);
    } catch (e) {
      // Token exchange needs the membership, so continue only when it already exists (for
      // example the default workspace's implicit membership); otherwise fail here rather
      // than report a setup whose tokens cannot work.
      if (!(await anthropic.isServiceAccountInWorkspace(account.id, workspaceId))) throw e;
      log(`service account ${account.id}: already a member of workspace ${workspaceId}`);
    }
    step = "creating or updating the federation rule";
    saved = await anthropic.upsertRule({
      spec: rule,
      issuerId: issuer.id,
      serviceAccountId: account.id,
      workspaceId,
    });
    log(`federation rule ${saved.id}: ${saved.created ? "created" : "updated"}`);
  } catch (e) {
    throw new Error(
      `the Claude side failed after the GitHub environment was set up, while ${step}: ${errorMessage(e)}\n` +
        (isForbidden(e) ? `${FORBIDDEN_HINT}\n` : "") +
        "Creating federation rules needs an OAuth token with the org:admin scope " +
        "(`ant auth login --scope org:admin`, then export it as ANTHROPIC_AUTH_TOKEN); " +
        "an API key or Admin API key is not accepted. Run the command again, or:\n\n" +
        consoleInstructions(input, rule, requestedWorkspace ?? null),
      { cause: e },
    );
  }

  for (const [name, value] of [
    [RULE_VARIABLE, saved.id],
    [ORG_VARIABLE, organizationId],
  ] as const) {
    const state = await gh.setVariable(input.repo, input.environment, name, value);
    log(`environment variable ${name}: ${state}`);
  }
  return { ruleId: saved.id, organizationId, workspaceId };
}

const FORBIDDEN_HINT =
  "A 403 means the token may not manage the organization. Its user needs the admin role, " +
  "and an individual Console account must first set up an organization " +
  "(platform.claude.com/settings/organization) before it can use the Admin API. " +
  "Creating the rule by hand, as below, does not use that API.";

function isForbidden(e: unknown): boolean {
  return typeof e === "object" && e !== null && (e as { status?: number }).status === 403;
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
