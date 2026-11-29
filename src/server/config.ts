export interface ServerConfig {
  appId: number;
  /** The App's slug; the orchestrator acts as `<slug>[bot]`. */
  appSlug: string;
  /** PKCS#8 PEM. `create-app` converts GitHub's PKCS#1 key. */
  privateKey: string;
  webhookSecret: string;
  /** `owner/repo` entries, compared case-insensitively. `*` allows every installation. */
  allowedRepos: string[];
  /** GitHub API base URL, for GitHub Enterprise Cloud with data residency. */
  githubApiUrl?: string;
  /** Environment passed to policies (`${VAR}`) and LLM adapters (API keys). */
  env: Record<string, string | undefined>;
}

export class ConfigError extends Error {
  constructor(missing: string[]) {
    super(`missing configuration: ${missing.join(", ")}`);
    this.name = "ConfigError";
  }
}

/** Read the server configuration from environment variables (any runtime). */
export function configFromEnv(env: Record<string, string | undefined>): ServerConfig {
  const missing = [
    "GITHUB_APP_ID",
    "GITHUB_APP_SLUG",
    "GITHUB_APP_PRIVATE_KEY",
    "GITHUB_WEBHOOK_SECRET",
    "ALLOWED_REPOS",
  ].filter((k) => !env[k]);
  if (missing.length) throw new ConfigError(missing);
  const appId = Number(env.GITHUB_APP_ID);
  if (!Number.isInteger(appId)) throw new ConfigError(["GITHUB_APP_ID (must be a number)"]);
  return {
    appId,
    appSlug: env.GITHUB_APP_SLUG as string,
    // Allow keys stored with literal "\n" (common for single-line secrets).
    privateKey: (env.GITHUB_APP_PRIVATE_KEY as string).replace(/\\n/g, "\n"),
    webhookSecret: env.GITHUB_WEBHOOK_SECRET as string,
    allowedRepos: (env.ALLOWED_REPOS as string)
      .split(",")
      .map((r) => r.trim().toLowerCase())
      .filter(Boolean),
    ...(env.GITHUB_API_URL ? { githubApiUrl: env.GITHUB_API_URL } : {}),
    env,
  };
}

export function isAllowed(config: ServerConfig, owner: string, repo: string): boolean {
  const full = `${owner}/${repo}`.toLowerCase();
  return config.allowedRepos.includes("*") || config.allowedRepos.includes(full);
}
