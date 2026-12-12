import * as core from "@actions/core";

/** The audience Anthropic's workload identity federation expects in the GitHub OIDC token. */
export const ANTHROPIC_OIDC_AUDIENCE = "https://api.anthropic.com";

interface OidcDeps {
  getIDToken: (audience: string) => Promise<string>;
  setSecret: (value: string) => void;
  warning: (message: string) => void;
}

/**
 * Lets the Claude API client use workload identity federation in GitHub Actions: when a
 * federation rule is configured and no other credential is present, fetch a GitHub OIDC
 * token and hand it to the SDK through the process environment (in memory, no file).
 *
 * Never throws. Without `id-token: write` (review events) there is no token; the
 * `anthropic` reviewers then report themselves unavailable and the policy's fallback applies.
 */
export async function provideAnthropicIdentityToken(
  env: NodeJS.ProcessEnv,
  deps: OidcDeps = {
    getIDToken: (audience) => core.getIDToken(audience),
    setSecret: (value) => core.setSecret(value),
    warning: (message) => core.warning(message),
  },
): Promise<void> {
  if (!env.ANTHROPIC_FEDERATION_RULE_ID) return;
  if (env.ANTHROPIC_API_KEY || env.ANTHROPIC_IDENTITY_TOKEN || env.ANTHROPIC_IDENTITY_TOKEN_FILE) {
    return;
  }
  try {
    const token = await deps.getIDToken(ANTHROPIC_OIDC_AUDIENCE);
    deps.setSecret(token);
    env.ANTHROPIC_IDENTITY_TOKEN = token;
  } catch (e) {
    deps.warning(
      `could not get a GitHub OIDC token for the Claude API (${e instanceof Error ? e.message : String(e)}); Claude reviewers are unavailable for this run`,
    );
  }
}
