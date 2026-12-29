/** The real GitHub and Anthropic clients behind `setup-claude-oidc`; thin, tested through fakes. */
import Anthropic from "@anthropic-ai/sdk";
import { Octokit } from "@octokit/rest";
import type { RepoRef } from "../github/port.js";
import type {
  AnthropicAdminPort,
  BranchPolicy,
  GitHubSetupPort,
  RepoFacts,
  RuleSpec,
} from "./claude-oidc.js";
import { subjectHasIds } from "./claude-oidc.js";

const isStatus = (e: unknown, status: number): boolean =>
  typeof e === "object" && e !== null && (e as { status?: number }).status === status;

interface EnvironmentResponse {
  deployment_branch_policy?: {
    protected_branches: boolean;
    custom_branch_policies: boolean;
  } | null;
  protection_rules?: {
    type: string;
    wait_timer?: number;
    prevent_self_review?: boolean;
    reviewers?: { type?: string; reviewer?: { id?: number } }[];
  }[];
}

export class OctokitSetupPort implements GitHubSetupPort {
  private readonly octokit: Octokit;

  constructor(token: string, baseUrl?: string) {
    this.octokit = new Octokit({ auth: token, ...(baseUrl ? { baseUrl } : {}) });
  }

  async getRepository(r: RepoRef): Promise<RepoFacts> {
    const { data } = await this.octokit.request("GET /repos/{owner}/{repo}", {
      owner: r.owner,
      repo: r.repo,
    });
    let prefix: string | null = null;
    try {
      const sub = await this.octokit.request(
        "GET /repos/{owner}/{repo}/actions/oidc/customization/sub",
        { owner: r.owner, repo: r.repo },
      );
      prefix = (sub.data as { sub_claim_prefix?: string }).sub_claim_prefix ?? null;
    } catch (e) {
      if (!isStatus(e, 403) && !isStatus(e, 404)) throw e;
    }
    return {
      owner: data.owner.login,
      name: data.name,
      ownerId: Number(data.owner.id),
      repoId: Number(data.id),
      defaultBranch: data.default_branch,
      subjectHasIds: subjectHasIds(prefix, data.created_at ?? null),
    };
  }

  async ensureEnvironment(r: RepoRef, environment: string) {
    let current: EnvironmentResponse | null = null;
    try {
      const { data } = await this.octokit.request(
        "GET /repos/{owner}/{repo}/environments/{environment_name}",
        { owner: r.owner, repo: r.repo, environment_name: environment },
      );
      current = data as EnvironmentResponse;
    } catch (e) {
      if (!isStatus(e, 404)) throw e;
    }
    const policy = current?.deployment_branch_policy;
    if (current && policy?.custom_branch_policies === true && policy.protected_branches === false) {
      return "unchanged" as const;
    }
    // PUT replaces the environment's protection rules, so resend the ones it already has.
    const wait = current?.protection_rules?.find((p) => p.type === "wait_timer");
    const required = current?.protection_rules?.find((p) => p.type === "required_reviewers");
    const reviewers = (required?.reviewers ?? []).flatMap<{ type: "User" | "Team"; id: number }>(
      (x) =>
        x.reviewer?.id !== undefined && (x.type === "User" || x.type === "Team")
          ? [{ type: x.type, id: x.reviewer.id }]
          : [],
    );
    await this.octokit.request("PUT /repos/{owner}/{repo}/environments/{environment_name}", {
      owner: r.owner,
      repo: r.repo,
      environment_name: environment,
      deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
      ...(wait?.wait_timer !== undefined ? { wait_timer: wait.wait_timer } : {}),
      ...(reviewers.length
        ? { reviewers, prevent_self_review: required?.prevent_self_review ?? false }
        : {}),
    });
    return current ? ("updated" as const) : ("created" as const);
  }

  async listBranchPolicies(r: RepoRef, environment: string): Promise<BranchPolicy[]> {
    const data = await this.octokit.paginate(
      "GET /repos/{owner}/{repo}/environments/{environment_name}/deployment-branch-policies",
      { owner: r.owner, repo: r.repo, environment_name: environment, per_page: 100 },
    );
    return data.flatMap((p) =>
      p.id !== undefined && p.name !== undefined
        ? [{ id: p.id, name: p.name, type: p.type ?? "branch" }]
        : [],
    );
  }

  async createBranchPolicy(r: RepoRef, environment: string, branch: string): Promise<void> {
    await this.octokit.request(
      "POST /repos/{owner}/{repo}/environments/{environment_name}/deployment-branch-policies",
      { owner: r.owner, repo: r.repo, environment_name: environment, name: branch, type: "branch" },
    );
  }

  async deleteBranchPolicy(r: RepoRef, environment: string, id: number): Promise<void> {
    await this.octokit.request(
      "DELETE /repos/{owner}/{repo}/environments/{environment_name}/deployment-branch-policies/{branch_policy_id}",
      { owner: r.owner, repo: r.repo, environment_name: environment, branch_policy_id: id },
    );
  }

  async setVariable(r: RepoRef, environment: string, name: string, value: string) {
    const route = { owner: r.owner, repo: r.repo, environment_name: environment };
    try {
      await this.octokit.request(
        "PATCH /repos/{owner}/{repo}/environments/{environment_name}/variables/{name}",
        { ...route, name, value },
      );
      return "updated" as const;
    } catch (e) {
      if (!isStatus(e, 404)) throw e;
    }
    await this.octokit.request(
      "POST /repos/{owner}/{repo}/environments/{environment_name}/variables",
      { ...route, name, value },
    );
    return "created" as const;
  }
}

/**
 * The Admin API needs an OAuth token with the org:admin scope (not an API key). It comes
 * from `ant auth login --scope org:admin`, exported as ANTHROPIC_AUTH_TOKEN.
 */
export function anthropicAdminClient(env: NodeJS.ProcessEnv): Anthropic {
  const authToken = env.ANTHROPIC_AUTH_TOKEN;
  // An API key in the environment must not be picked up: the Admin API rejects it.
  return new Anthropic(authToken ? { authToken } : { apiKey: null, authToken: null });
}

export class AnthropicSdkAdminPort implements AnthropicAdminPort {
  constructor(private readonly client: Anthropic) {}

  private get org() {
    return this.client.beta.organization;
  }

  async organizationId(): Promise<string> {
    return (await this.org.retrieve()).id;
  }

  async listWorkspaces() {
    const out: { id: string; name: string }[] = [];
    for await (const w of this.org.workspaces.list({ include_default: true })) {
      if (w.archived_at === null) out.push({ id: w.id, name: w.name });
    }
    return out;
  }

  async ensureIssuer(url: string, name: string) {
    for await (const i of this.org.federation.issuers.list()) {
      if (i.issuer_url.replace(/\/$/, "") === url) return { id: i.id, created: false };
    }
    const created = await this.org.federation.issuers.create({
      issuer_url: url,
      name,
      jwks: { type: "discovery" },
    });
    return { id: created.id, created: true };
  }

  async ensureServiceAccount(name: string) {
    for await (const a of this.org.serviceAccounts.list()) {
      if (a.name === name) return { id: a.id, created: false };
    }
    const created = await this.org.serviceAccounts.create({
      name,
      description: "review-orchestrator reviews through GitHub OIDC",
      organization_role: "developer",
    });
    return { id: created.id, created: true };
  }

  async addServiceAccountToWorkspace(serviceAccountId: string, workspaceId: string) {
    await this.org.serviceAccounts.workspaces.add(serviceAccountId, {
      workspace_id: workspaceId,
      workspace_role: "workspace_developer",
    });
  }

  async isServiceAccountInWorkspace(serviceAccountId: string, workspaceId: string) {
    for await (const m of this.org.serviceAccounts.workspaces.list(serviceAccountId)) {
      if (m.workspace_id === workspaceId) return true;
    }
    return false;
  }

  async upsertRule(args: {
    spec: RuleSpec;
    issuerId: string;
    serviceAccountId: string;
    workspaceId: string;
  }) {
    const { spec } = args;
    const match = {
      subject_prefix: spec.subject,
      claims: spec.claims,
      ...(spec.condition ? { condition: spec.condition } : {}),
    };
    const target = { type: "service_account" as const, service_account_id: args.serviceAccountId };
    for await (const rule of this.org.federation.rules.list({ issuer_id: args.issuerId })) {
      if (rule.name !== spec.name) continue;
      // Never take over a rule that pins another repository.
      const pinned = rule.match?.claims?.repository_id;
      if (pinned !== undefined && pinned !== spec.claims.repository_id) {
        throw new Error(
          `federation rule ${rule.name} (${rule.id}) pins repository ${pinned}, not ${spec.claims.repository_id}; rename or archive it first`,
        );
      }
      const updated = await this.org.federation.rules.update(rule.id, {
        match,
        target,
        oauth_scope: spec.oauthScope,
        token_lifetime_seconds: spec.tokenLifetimeSeconds,
        workspace_id: args.workspaceId,
      });
      return { id: updated.id, created: false };
    }
    const created = await this.org.federation.rules.create({
      issuer_id: args.issuerId,
      name: spec.name,
      match,
      target,
      oauth_scope: spec.oauthScope,
      token_lifetime_seconds: spec.tokenLifetimeSeconds,
      workspace_id: args.workspaceId,
      description: "review-orchestrator: GitHub environment subject, pinned by repository IDs",
    });
    return { id: created.id, created: true };
  }
}
