import * as core from "@actions/core";
import { AnthropicClient } from "../../llm/anthropic.js";
import {
  provideAnthropicIdentityToken,
  readIdentityToken,
  type TokenRefresher,
} from "./anthropic-oidc.js";

/** Cheap model for the check; override with ANTHROPIC_CHECK_MODEL. */
export const DEFAULT_CHECK_MODEL = "claude-haiku-5-5";

/** Claims of the GitHub OIDC token that are safe to log and decide whether a rule matches. */
const LOGGED_CLAIMS = [
  "sub",
  "aud",
  "environment",
  "workflow_ref",
  "ref",
  "event_name",
  "repository",
  "repository_id",
  "repository_owner",
  "repository_owner_id",
] as const;

export interface ClaudeAuthCheckDeps {
  provideToken: (env: NodeJS.ProcessEnv) => Promise<TokenRefresher | void>;
  /** Builds the client the reviewers use and counts the tokens of one message. */
  countTokens: (model: string, env: NodeJS.ProcessEnv, text: string) => Promise<number>;
  info: (message: string) => void;
  setFailed: (message: string) => void;
}

const defaultDeps: ClaudeAuthCheckDeps = {
  provideToken: (env) => provideAnthropicIdentityToken(env),
  countTokens: (model, env, text) =>
    new AnthropicClient(
      { adapter: "anthropic", model, api_key_secret: "ANTHROPIC_API_KEY" } as ConstructorParameters<
        typeof AnthropicClient
      >[0],
      env,
    ).countTokens(text),
  info: (m) => core.info(m),
  setFailed: (m) => core.setFailed(m),
};

/** The payload of a JWT, decoded without verification (only to show non-secret claims). */
export function decodeJwtClaims(token: string): Record<string, unknown> | null {
  const part = token.split(".")[1];
  if (!part) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const HINTS = [
  "The federation rule's subject must equal repo:<owner>/<repo>:environment:review-orchestrator exactly (compare it with `sub` above); a rule made from the wizard's guided fields uses a ref-based subject. Do not click 'regenerate from guided fields' after editing it.",
  "The job must run in the environment review-orchestrator (an absent `environment` claim means it did not).",
  "A CEL condition on workflow_ref must match the `workflow_ref` above, workflow file and ref included.",
  "The rule must cover the workspace of the rule's organization: select one workspace, or set ANTHROPIC_WORKSPACE_ID.",
  "ANTHROPIC_FEDERATION_RULE_ID and ANTHROPIC_ORGANIZATION_ID must be set as variables of the environment and passed to the step.",
  "The job needs `permissions: id-token: write`.",
  "An old ANTHROPIC_API_KEY secret outranks federation; remove it.",
];

/**
 * Verifies the Claude credential the way a review would use it, without handling a pull
 * request: gets the GitHub OIDC token, logs its non-secret claims, and calls the token
 * counting endpoint (no message is created, nothing is billed). Never throws.
 */
export async function runClaudeAuthCheck(
  env: NodeJS.ProcessEnv,
  deps: ClaudeAuthCheckDeps = defaultDeps,
): Promise<void> {
  const model = env.ANTHROPIC_CHECK_MODEL || DEFAULT_CHECK_MODEL;
  const viaKey = Boolean(env.ANTHROPIC_API_KEY);
  let refresher: TokenRefresher | void = undefined;
  try {
    if (!viaKey) {
      refresher = await deps.provideToken(env);
      const token = readIdentityToken(env);
      const claims = token ? decodeJwtClaims(token) : null;
      if (claims) {
        deps.info("GitHub OIDC token claims (compare them with the federation rule):");
        for (const name of LOGGED_CLAIMS) {
          deps.info(`  ${name}: ${JSON.stringify(claims[name] ?? null)}`);
        }
      }
    }
    const tokens = await deps.countTokens(model, env, "ping");
    deps.info(
      `Claude auth OK: counted ${tokens} tokens on ${model} using ${viaKey ? "an API key (ANTHROPIC_API_KEY)" : "workload identity federation (GitHub OIDC)"}. Token counting is not billed.`,
    );
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    deps.setFailed(
      `Claude auth check failed (${viaKey ? "API key" : "workload identity federation"}): ${message}\nCommon causes:\n${HINTS.map((h) => `- ${h}`).join("\n")}\nSee docs/anthropic-oidc.md.`,
    );
  } finally {
    refresher?.stop();
  }
}
