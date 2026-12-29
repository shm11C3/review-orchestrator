import { createAppAuth } from "@octokit/auth-app";
import { Octokit } from "@octokit/rest";
import type { AppIdentity } from "../../github/octokit.js";
import { toPkcs8 } from "../../setup/github-app.js";

/**
 * What the Action writes with; a token never gets more than this, whatever the App has.
 * An App needs `contents: write` for its approval to count as a required one, but GitHub
 * looks at the installation for that, so the token stays read-only (ADR 0023).
 */
const TOKEN_PERMISSIONS = {
  checks: "write",
  statuses: "write",
  pull_requests: "write",
  issues: "write",
  contents: "read",
  metadata: "read",
} as const;

export interface IdentityInputs {
  /** The workflow token, used when no App is configured. */
  githubToken: string;
  appId: string;
  appSlug: string;
  appPrivateKey: string;
  owner: string;
  repo: string;
  apiUrl?: string;
}

export interface ActionIdentity {
  token: string;
  /** Login the orchestrator's reviews and comments appear under. */
  botLogin: string;
  /** Set when running as the repository owner's own GitHub App. */
  app?: AppIdentity;
  /** Invalidates an App token; does nothing for the workflow token. */
  revoke: () => Promise<void>;
}

/**
 * Who the Action acts as: github-actions[bot] with the workflow token, or the user's own
 * GitHub App with an installation token limited to this repository (ADR 0023).
 *
 * A half-configured App is an error, never a fallback to the workflow token: the identity
 * would change between runs, and each one ignores the other's reviews and check runs.
 */
export async function resolveIdentity(
  i: IdentityInputs,
  deps: { setSecret: (value: string) => void; fetch?: typeof fetch },
): Promise<ActionIdentity> {
  const app = { "app-id": i.appId, "app-slug": i.appSlug, "app-private-key": i.appPrivateKey };
  const missing = Object.entries(app).flatMap(([name, value]) => (value.trim() ? [] : [name]));
  if (missing.length === Object.keys(app).length) {
    if (!i.githubToken) throw new Error("github-token is required when no GitHub App is set");
    return { token: i.githubToken, botLogin: "github-actions[bot]", revoke: async () => {} };
  }
  if (missing.length > 0) {
    throw new Error(
      `the GitHub App is only partly configured: ${missing.join(", ")} is empty. A secret that is not set, or not available to this event, arrives empty`,
    );
  }
  const appId = Number(i.appId);
  if (!Number.isInteger(appId) || appId <= 0) throw new Error("app-id must be a number");

  const options = {
    ...(i.apiUrl ? { baseUrl: i.apiUrl } : {}),
    ...(deps.fetch ? { request: { fetch: deps.fetch } } : {}),
  };
  const octokit = new Octokit({
    ...options,
    authStrategy: createAppAuth,
    auth: { appId, privateKey: privateKey(i.appPrivateKey) },
  });

  // The slug is also what the workflow filters the App's own events by, so a wrong one must
  // not go unnoticed.
  const { data: self } = await octokit.apps.getAuthenticated();
  if (self?.slug !== i.appSlug) {
    throw new Error(`app-slug is "${i.appSlug}", but App ${appId} is "${self?.slug}"`);
  }
  const { data: installation } = await octokit.apps
    .getRepoInstallation({ owner: i.owner, repo: i.repo })
    .catch((e: unknown) => {
      if ((e as { status?: number }).status !== 404) throw e;
      throw new Error(`the GitHub App ${i.appSlug} is not installed on ${i.owner}/${i.repo}`);
    });
  const { data: access } = await octokit.apps.createInstallationAccessToken({
    installation_id: installation.id,
    repositories: [i.repo],
    permissions: TOKEN_PERMISSIONS,
  });
  deps.setSecret(access.token);
  return {
    token: access.token,
    botLogin: `${i.appSlug}[bot]`,
    app: { id: appId, slug: i.appSlug },
    revoke: async () => {
      await new Octokit({ ...options, auth: access.token }).apps.revokeInstallationAccessToken();
    },
  };
}

/** Accepts the .pem file as GitHub gives it, or on one line with literal "\n". */
function privateKey(value: string): string {
  try {
    return toPkcs8(value.replace(/\\n/g, "\n").trim());
  } catch {
    // The parser's own message could quote part of the key.
    throw new Error("app-private-key is not a PEM private key; use the whole .pem file");
  }
}
