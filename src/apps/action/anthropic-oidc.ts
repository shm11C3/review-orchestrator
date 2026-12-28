import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as core from "@actions/core";

/** The audience Anthropic's workload identity federation expects in the GitHub OIDC token. */
export const ANTHROPIC_OIDC_AUDIENCE = "https://api.anthropic.com";

/** The token is replaced when less than this is left of its validity. */
export const REFRESH_MARGIN_MS = 60_000;
/** Without a readable `exp`, refresh on this interval (GitHub's token lives about five minutes). */
const FALLBACK_INTERVAL_MS = 4 * 60_000;
/** Never wake up more often than this, whatever the token says. */
const MIN_DELAY_MS = 5_000;
/** After a failed refresh, try again after this long. */
const RETRY_DELAY_MS = 15_000;

/** Stops the refresh timer and removes the token file. Safe to call more than once. */
export interface TokenRefresher {
  stop(): void;
}

const NOOP: TokenRefresher = { stop: () => undefined };

export interface OidcDeps {
  getIDToken: (audience: string) => Promise<string>;
  setSecret: (value: string) => void;
  warning: (message: string) => void;
  /** Writes the token file (mode 0600) in a private directory and returns its path. */
  writeToken: (env: NodeJS.ProcessEnv, token: string, existing: string | null) => string;
  removeToken: (path: string) => void;
  now: () => number;
  /** Must return a handle that does not keep the process alive. */
  setTimer: (fn: () => void, ms: number) => unknown;
  clearTimer: (handle: unknown) => void;
}

/**
 * Writes the token atomically (the SDK re-reads the file on every exchange and must never
 * see half of it). The directory is created once, under RUNNER_TEMP, readable only by us.
 */
export function writeTokenFile(
  env: NodeJS.ProcessEnv,
  token: string,
  existing: string | null,
): string {
  let path = existing;
  if (!path) {
    const base = env.RUNNER_TEMP || tmpdir();
    mkdirSync(base, { recursive: true });
    path = join(mkdtempSync(join(base, "anthropic-oidc-")), "identity-token");
  }
  const staging = `${path}.next`;
  writeFileSync(staging, token, { mode: 0o600 });
  renameSync(staging, path);
  return path;
}

/** Removes the private directory the token file lives in. */
export function removeTokenFile(path: string): void {
  rmSync(dirname(path), { recursive: true, force: true });
}

export const defaultOidcDeps: OidcDeps = {
  getIDToken: (audience) => core.getIDToken(audience),
  setSecret: (value) => core.setSecret(value),
  warning: (message) => core.warning(message),
  writeToken: writeTokenFile,
  removeToken: removeTokenFile,
  now: () => Date.now(),
  setTimer: (fn, ms) => setTimeout(fn, ms).unref(),
  clearTimer: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

/** `exp` of a JWT in milliseconds since the epoch, or null when it cannot be read. */
export function tokenExpiryMs(token: string): number | null {
  const part = token.split(".")[1];
  if (!part) return null;
  try {
    const claims: unknown = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    const exp = (claims as { exp?: unknown } | null)?.exp;
    return typeof exp === "number" && Number.isFinite(exp) ? exp * 1000 : null;
  } catch {
    return null;
  }
}

/** When to fetch the next token: REFRESH_MARGIN_MS before expiry, never sooner than MIN_DELAY_MS. */
export function refreshDelayMs(token: string, now: number): number {
  const exp = tokenExpiryMs(token);
  if (exp === null) return FALLBACK_INTERVAL_MS;
  return Math.max(MIN_DELAY_MS, exp - now - REFRESH_MARGIN_MS);
}

/** The token a client would use now: the file the Action keeps fresh, else the value. */
export function readIdentityToken(env: NodeJS.ProcessEnv): string | null {
  const file = env.ANTHROPIC_IDENTITY_TOKEN_FILE;
  if (file) {
    try {
      return readFileSync(file, "utf8").trim() || null;
    } catch {
      return null;
    }
  }
  return env.ANTHROPIC_IDENTITY_TOKEN || null;
}

/**
 * Lets the Claude API client use workload identity federation in GitHub Actions: when a
 * federation rule is configured and no other credential is present, fetch a GitHub OIDC
 * token, keep it in a file under RUNNER_TEMP (mode 0600) and point
 * ANTHROPIC_IDENTITY_TOKEN_FILE at it. The SDK re-reads that file on every token
 * exchange, so a timer replaces the token shortly before it expires (it lives about five
 * minutes, a run may take longer). The token is masked and never logged.
 *
 * Never throws. Without `id-token: write` (review events) there is no token; the
 * `anthropic` reviewers then report themselves unavailable and the policy's fallback applies.
 * Call `stop()` on the result when the run ends.
 */
export async function provideAnthropicIdentityToken(
  env: NodeJS.ProcessEnv,
  deps: OidcDeps = defaultOidcDeps,
): Promise<TokenRefresher> {
  if (!env.ANTHROPIC_FEDERATION_RULE_ID) return NOOP;
  if (env.ANTHROPIC_API_KEY || env.ANTHROPIC_IDENTITY_TOKEN || env.ANTHROPIC_IDENTITY_TOKEN_FILE) {
    return NOOP;
  }

  let path: string | null = null;
  let timer: unknown = null;
  let stopped = false;

  const fetchAndStore = async (): Promise<string> => {
    const token = await deps.getIDToken(ANTHROPIC_OIDC_AUDIENCE);
    deps.setSecret(token);
    if (stopped) return token; // the run ended while the token was in flight
    path = deps.writeToken(env, token, path);
    env.ANTHROPIC_IDENTITY_TOKEN_FILE = path;
    return token;
  };

  const schedule = (ms: number) => {
    if (stopped) return;
    timer = deps.setTimer(() => void refresh(), ms);
  };

  const refresh = async () => {
    if (stopped) return;
    try {
      const token = await fetchAndStore();
      schedule(refreshDelayMs(token, deps.now()));
    } catch (e) {
      deps.warning(
        `could not refresh the GitHub OIDC token for the Claude API (${e instanceof Error ? e.message : String(e)}); retrying`,
      );
      schedule(RETRY_DELAY_MS);
    }
  };

  try {
    const token = await fetchAndStore();
    schedule(refreshDelayMs(token, deps.now()));
  } catch (e) {
    deps.warning(
      `could not get a GitHub OIDC token for the Claude API (${e instanceof Error ? e.message : String(e)}); Claude reviewers are unavailable for this run`,
    );
    return NOOP;
  }

  return {
    stop() {
      if (stopped) return;
      stopped = true;
      if (timer !== null) deps.clearTimer(timer);
      if (path) {
        try {
          deps.removeToken(path);
        } catch {
          // The runner is ephemeral; a leftover file is not worth failing the job for.
        }
      }
    },
  };
}
