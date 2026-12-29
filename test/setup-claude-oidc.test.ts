import { describe, expect, it } from "vitest";
import { AnthropicSdkAdminPort } from "../src/setup/claude-oidc-clients.js";
import {
  type AnthropicAdminPort,
  applySetup,
  type BranchPolicy,
  buildRuleSpec,
  type GitHubSetupPort,
  ORG_VARIABLE,
  RULE_VARIABLE,
  renderPlan,
  resolveWorkspace,
  type SetupInput,
  slug,
  subjectHasIds,
} from "../src/setup/claude-oidc.js";

const input: SetupInput = {
  repo: { owner: "Acme", repo: "bookmarks" },
  environment: "review-orchestrator",
  branch: "main",
  ownerId: 7,
  repoId: 42,
  subjectHasIds: false,
  pinWorkflow: true,
};

function fakes(
  over: { policies?: BranchPolicy[]; workspaces?: { id: string; name: string }[] } = {},
) {
  const calls: string[] = [];
  const variables = new Map<string, string>();
  let policies = over.policies ?? [];
  const gh: GitHubSetupPort = {
    getRepository: async () => ({
      owner: "Acme",
      name: "bookmarks",
      ownerId: 7,
      repoId: 42,
      defaultBranch: "main",
      subjectHasIds: false,
    }),
    ensureEnvironment: async () => (calls.push("env"), "created"),
    listBranchPolicies: async () => policies,
    createBranchPolicy: async (_r, _e, b) => {
      calls.push(`policy+${b}`);
      policies = [...policies, { id: 99, name: b, type: "branch" }];
    },
    deleteBranchPolicy: async (_r, _e, id) => {
      calls.push(`policy-${id}`);
      policies = policies.filter((p) => p.id !== id);
    },
    setVariable: async (_r, _e, n, v) => {
      calls.push(`var ${n}`);
      variables.set(n, v);
      return "created";
    },
  };
  const rules: unknown[] = [];
  const anthropic: AnthropicAdminPort = {
    organizationId: async () => "org-1",
    listWorkspaces: async () => over.workspaces ?? [{ id: "wrkspc_1", name: "Default" }],
    ensureIssuer: async () => ({ id: "fdis_1", created: false }),
    ensureServiceAccount: async () => ({ id: "svac_1", created: true }),
    addServiceAccountToWorkspace: async () => void calls.push("member"),
    isServiceAccountInWorkspace: async () => false,
    upsertRule: async (args) => {
      calls.push("rule");
      rules.push(args);
      return { id: "fdrl_1", created: true };
    },
  };
  return { gh, anthropic, calls, variables, rules, policies: () => policies };
}

describe("buildRuleSpec", () => {
  it("pins the environment subject, the numeric IDs and the workflow file on the default branch", () => {
    // Protects: docs/anthropic-oidc.md step 2, which a wrong rule silently breaks.
    const r = buildRuleSpec(input);
    expect(r.subject).toBe("repo:Acme/bookmarks:environment:review-orchestrator");
    expect(r.subject.endsWith("*")).toBe(false);
    expect(r.claims).toEqual({
      repository_owner: "Acme",
      repository: "Acme/bookmarks",
      repository_owner_id: "7",
      repository_id: "42",
    });
    expect(r.condition).toBe(
      'claims.workflow_ref == "Acme/bookmarks/.github/workflows/review-orchestrator.yml@refs/heads/main"',
    );
    expect(r.oauthScope).toBe("workspace:developer");
    expect(r.name).toBe("review-orchestrator-acme-bookmarks-42");
  });

  it("uses the ID-based subject when GitHub issues it for the repository", () => {
    // Protects: the subject is matched exactly, so the name-only form rejects every token
    // of a repository created since 2026-07-15.
    expect(buildRuleSpec({ ...input, subjectHasIds: true }).subject).toBe(
      "repo:Acme@7/bookmarks@42:environment:review-orchestrator",
    );
  });

  it("takes the subject form from GitHub's prefix, and from the creation date without one", () => {
    // Protects: an old repository renamed later has IDs, and an unreadable setting does not
    // fall back to the form new repositories never get.
    expect(subjectHasIds("repo:Acme@7/bookmarks@42", "2024-01-01T00:00:00Z")).toBe(true);
    expect(subjectHasIds("repo:Acme/bookmarks", "2026-11-29T09:48:51Z")).toBe(false);
    expect(subjectHasIds(null, "2026-11-29T09:48:51Z")).toBe(true);
    expect(subjectHasIds(null, "2024-01-01T00:00:00Z")).toBe(false);
  });

  it("omits the CEL condition when the workflow pin is switched off", () => {
    expect(buildRuleSpec({ ...input, pinWorkflow: false }).condition).toBeNull();
  });

  it("refuses names that could break out of the CEL string or the subject", () => {
    // Protects: a hostile --branch or --environment cannot widen the rule.
    for (const bad of [
      { branch: 'main" || true || "' },
      { environment: "x:y*" },
      { repo: { owner: "a", repo: "b c" } },
    ]) {
      expect(() => buildRuleSpec({ ...input, ...bad })).toThrow(/unsupported characters/);
    }
  });

  it("makes Anthropic slugs from mixed-case, punctuated names", () => {
    expect(slug("Review-Orchestrator_Acme/My.Repo")).toBe("review-orchestrator-acme-my-repo");
  });
});

describe("renderPlan", () => {
  it("states that nothing was changed and shows every value that would be created", () => {
    // Protects: the dry run (the default) is reviewable before --apply.
    const text = renderPlan(input, buildRuleSpec(input), null);
    for (const part of [
      "repo:Acme/bookmarks:environment:review-orchestrator",
      "repository_id",
      "workflow_ref",
      "limited to main",
      RULE_VARIABLE,
      ORG_VARIABLE,
      "Nothing was changed",
    ]) {
      expect(text).toContain(part);
    }
  });
});

describe("resolveWorkspace", () => {
  it("uses the requested workspace, or the only one, and otherwise asks which", async () => {
    // Protects: the rule covers exactly one workspace, never all of them by default.
    const one = fakes().anthropic;
    expect(await resolveWorkspace(one, "wrkspc_x")).toBe("wrkspc_x");
    expect(await resolveWorkspace(one, undefined)).toBe("wrkspc_1");
    const many = fakes({
      workspaces: [
        { id: "a", name: "A" },
        { id: "b", name: "B" },
      ],
    }).anthropic;
    await expect(resolveWorkspace(many, undefined)).rejects.toThrow(
      /--workspace.*a \(A\), b \(B\)/,
    );
  });
});

describe("applySetup", () => {
  it("restricts the environment before creating the rule, then sets the variables from the rule", async () => {
    // Protects: no moment where a run could create the environment unrestricted, and the
    // variables carry the real IDs.
    const f = fakes();
    const logs: string[] = [];
    const result = await applySetup(input, undefined, f.gh, f.anthropic, (m) => logs.push(m));
    expect(f.calls).toEqual([
      "env",
      "policy+main",
      "member",
      "rule",
      `var ${RULE_VARIABLE}`,
      `var ${ORG_VARIABLE}`,
    ]);
    expect(f.variables.get(RULE_VARIABLE)).toBe("fdrl_1");
    expect(f.variables.get(ORG_VARIABLE)).toBe("org-1");
    expect(result.workspaceId).toBe("wrkspc_1");
    expect(f.rules).toHaveLength(1);
  });

  it("limits the environment to the default branch alone, removing other branch policies", async () => {
    // Protects: an old policy that allows another branch cannot keep a way to get a token.
    const f = fakes({
      policies: [
        { id: 1, name: "main", type: "branch" },
        { id: 2, name: "feature/*", type: "branch" },
        { id: 3, name: "v*", type: "tag" },
      ],
    });
    await applySetup(input, undefined, f.gh, f.anthropic, () => undefined);
    expect(f.policies().map((p) => p.name)).toEqual(["main"]);
    expect(f.calls).not.toContain("policy+main");
  });

  it("on a 403, names the failed step and says an individual account cannot use the Admin API", async () => {
    // Protects: "Missing permissions" alone sends the adopter back to log in again, which
    // cannot help an individual Console account.
    const f = fakes();
    f.anthropic.ensureIssuer = async () => {
      throw Object.assign(new Error("403 Missing permissions"), { status: 403 });
    };
    const error = await applySetup(input, undefined, f.gh, f.anthropic, () => undefined).catch(
      (e: Error) => e,
    );
    expect((error as Error).message).toContain("while finding or creating the GitHub issuer");
    expect((error as Error).message).toContain("individual Console account");
    expect(f.variables.size).toBe(0);
  });

  it("when the Claude side fails, keeps the GitHub environment and prints the Console values", async () => {
    // Protects: an adopter without an org:admin token still gets the restriction and can finish by hand.
    const f = fakes();
    f.anthropic.upsertRule = async () => {
      throw new Error("403 permission_error");
    };
    const error = await applySetup(input, undefined, f.gh, f.anthropic, () => undefined).catch(
      (e: Error) => e,
    );
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain("403 permission_error");
    expect(message).toContain("org:admin");
    expect(message).toContain("repo:Acme/bookmarks:environment:review-orchestrator");
    expect(f.calls).toContain("policy+main");
    expect(f.calls.some((c) => c.startsWith("var "))).toBe(false);
  });

  it("continues when adding fails but the service account is already a member", async () => {
    // Protects: the default workspace's implicit membership cannot be added twice.
    const f = fakes();
    f.anthropic.addServiceAccountToWorkspace = async () => {
      throw new Error("already a member");
    };
    f.anthropic.isServiceAccountInWorkspace = async () => true;
    const logs: string[] = [];
    await applySetup(input, undefined, f.gh, f.anthropic, (m) => logs.push(m));
    expect(logs.join("\n")).toContain("already a member of workspace");
    expect(f.calls).toContain("rule");
  });

  it("stops before creating the rule when membership cannot be added and does not exist", async () => {
    // Protects: token exchange checks membership, so such a rule could never authenticate.
    const f = fakes();
    f.anthropic.addServiceAccountToWorkspace = async () => {
      throw new Error("forbidden");
    };
    await expect(applySetup(input, undefined, f.gh, f.anthropic, () => {})).rejects.toThrow(
      "forbidden",
    );
    expect(f.calls).not.toContain("rule");
  });

  it("gives repositories that differ only in punctuation different rule names", () => {
    // Protects: one repository's setup must never overwrite another's rule.
    const a = buildRuleSpec({ ...input, repo: { owner: "Acme", repo: "my.repo" }, repoId: 1 });
    const b = buildRuleSpec({ ...input, repo: { owner: "Acme", repo: "my-repo" }, repoId: 2 });
    expect(a.name).not.toBe(b.name);
  });
});

const list = (items: unknown[]) => () =>
  (async function* () {
    yield* items;
  })();

/** A client whose list() calls are async iterables over canned data, recording writes. */
function fakeClient(existingRules: { id: string; name: string; match?: unknown }[]) {
  const writes: { op: string; id?: string; params: Record<string, unknown> }[] = [];
  const client = {
    beta: {
      organization: {
        federation: {
          issuers: {
            list: list([
              { id: "fdis_gh", issuer_url: "https://token.actions.githubusercontent.com/" },
            ]),
            create: async () => ({ id: "fdis_new" }),
          },
          rules: {
            list: list(existingRules),
            create: async (params: Record<string, unknown>) => {
              writes.push({ op: "create", params });
              return { id: "fdrl_new" };
            },
            update: async (id: string, params: Record<string, unknown>) => {
              writes.push({ op: "update", id, params });
              return { id };
            },
          },
        },
      },
    },
  };
  return { client: client as never, writes };
}

describe("AnthropicSdkAdminPort", () => {
  const args = {
    spec: buildRuleSpec(input),
    issuerId: "fdis_gh",
    serviceAccountId: "svac_1",
    workspaceId: "wrkspc_1",
  };

  it("creates the rule with the exact subject and one workspace, or updates the one with the same name", async () => {
    // Protects: re-running --apply converges on one rule instead of failing on a duplicate name (409).
    const fresh = fakeClient([]);
    expect(await new AnthropicSdkAdminPort(fresh.client).upsertRule(args)).toEqual({
      id: "fdrl_new",
      created: true,
    });
    const params = fresh.writes[0]?.params as Record<string, unknown>;
    expect(params.match).toMatchObject({
      subject_prefix: "repo:Acme/bookmarks:environment:review-orchestrator",
      claims: { repository_id: "42", repository_owner_id: "7" },
    });
    expect(params.workspace_id).toBe("wrkspc_1");
    expect(params.applies_to_all_workspaces).toBeUndefined();
    expect(params.oauth_scope).toBe("workspace:developer");

    const again = fakeClient([{ id: "fdrl_old", name: args.spec.name }]);
    expect(await new AnthropicSdkAdminPort(again.client).upsertRule(args)).toEqual({
      id: "fdrl_old",
      created: false,
    });
    expect(again.writes[0]).toMatchObject({ op: "update", id: "fdrl_old" });
  });

  it("refuses to update a same-named rule that pins another repository", async () => {
    // Protects: a name collision never rewrites another repository's subject and ID claims.
    const other = fakeClient([
      { id: "fdrl_other", name: args.spec.name, match: { claims: { repository_id: "99" } } },
    ]);
    await expect(new AnthropicSdkAdminPort(other.client).upsertRule(args)).rejects.toThrow(
      "pins repository 99",
    );
    expect(other.writes).toEqual([]);
  });

  it("finds the GitHub issuer even when the stored URL has a trailing slash", async () => {
    // Protects: no second issuer is created for the same URL.
    const { client } = fakeClient([]);
    const issuer = await new AnthropicSdkAdminPort(client).ensureIssuer(
      "https://token.actions.githubusercontent.com",
      "github-actions",
    );
    expect(issuer).toEqual({ id: "fdis_gh", created: false });
  });
});
