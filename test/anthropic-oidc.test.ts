import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { identityTokenFromFile } from "@anthropic-ai/sdk/lib/credentials/identity-token";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type OidcDeps,
  provideAnthropicIdentityToken,
  readIdentityToken,
  refreshDelayMs,
  removeTokenFile,
  tokenExpiryMs,
  writeTokenFile,
} from "../src/apps/action/anthropic-oidc.js";
import { AnthropicClient, resetFederatedClients } from "../src/llm/anthropic.js";
import { LlmError } from "../src/llm/client.js";

const config = {
  adapter: "anthropic" as const,
  model: "claude-opus-5-5",
  api_key_secret: "ANTHROPIC_API_KEY",
  max_patch_chars: 1000,
} as ConstructorParameters<typeof AnthropicClient>[0];

const WIF = {
  ANTHROPIC_FEDERATION_RULE_ID: "fdrl_1",
  ANTHROPIC_ORGANIZATION_ID: "org-1",
  ANTHROPIC_IDENTITY_TOKEN: "jwt",
};

/** The SDK client inside an AnthropicClient. */
const sdk = (c: AnthropicClient) => (c as unknown as { client: unknown }).client;

const thrown = (fn: () => unknown): unknown => {
  try {
    fn();
  } catch (e) {
    return e;
  }
  return undefined;
};

describe("AnthropicClient credentials", () => {
  beforeEach(() => resetFederatedClients());

  it("shares one federated SDK client across triage and reviewers, so the GitHub token is exchanged once", () => {
    // Anthropic rejects a second exchange of the same OIDC token (jti_reused); per-client
    // token caches made every Claude call after the first fail in a real run.
    const env = {
      ...WIF,
      ANTHROPIC_IDENTITY_TOKEN: undefined,
      ANTHROPIC_IDENTITY_TOKEN_FILE: "/tmp/t",
    };
    const triage = new AnthropicClient({ ...config, model: "claude-haiku-5-5" }, env);
    const reviewer = new AnthropicClient({ ...config, model: "claude-sonnet-5-5" }, env);
    expect(sdk(triage)).toBe(sdk(reviewer));
    const other = new AnthropicClient(config, { ...env, ANTHROPIC_FEDERATION_RULE_ID: "fdrl_2" });
    expect(sdk(other)).not.toBe(sdk(triage));
  });

  it("uses the API key when it is set, even if federation variables are also present", () => {
    expect(() => new AnthropicClient(config, { ANTHROPIC_API_KEY: "k", ...WIF })).not.toThrow();
  });

  it("builds a federated client from the environment when there is no API key", () => {
    const { ANTHROPIC_IDENTITY_TOKEN: token, ...rest } = WIF;
    // A token given by value is read by the SDK from process.env.
    vi.stubEnv("ANTHROPIC_IDENTITY_TOKEN", token);
    expect(() => new AnthropicClient(config, WIF)).not.toThrow();
    vi.unstubAllEnvs();
    expect(
      () => new AnthropicClient(config, { ...rest, ANTHROPIC_IDENTITY_TOKEN_FILE: "/tmp/t" }),
    ).not.toThrow();
  });

  it("reports a token the SDK cannot see as a config error, not a crash", () => {
    const error = thrown(() => new AnthropicClient(config, WIF));
    expect((error as LlmError).kind).toBe("config");
  });

  it("without any credential, fails as a config error naming both options", () => {
    for (const env of [{}, { ANTHROPIC_FEDERATION_RULE_ID: "fdrl_1" }]) {
      const error = thrown(() => new AnthropicClient(config, env));
      expect(error).toBeInstanceOf(LlmError);
      expect((error as LlmError).kind).toBe("config");
      expect((error as LlmError).message).toContain("ANTHROPIC_API_KEY");
      expect((error as LlmError).message).toContain("ANTHROPIC_FEDERATION_RULE_ID");
    }
  });
});

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
/** A JWT that expires `ttlMs` after `issuedAt`; the signature is a marker for leak checks. */
const jwtExpiring = (issuedAt: number, ttlMs: number, n: number) =>
  `${b64({ alg: "RS256" })}.${b64({ exp: Math.floor((issuedAt + ttlMs) / 1000), n })}.SECRET-SIG-${n}`;

/** Fake clock, timers and files, so refresh behaviour is tested without waiting. */
function harness(opts: { tokenTtlMs?: number; failAt?: number[] } = {}) {
  const ttl = opts.tokenTtlMs ?? 300_000;
  const state = {
    clock: 1_700_000_000_000,
    issued: 0,
    audiences: [] as string[],
    secrets: [] as string[],
    warnings: [] as string[],
    files: new Map<string, string>(),
    removed: [] as string[],
    timers: [] as { ms: number; fn: () => void; cleared: boolean }[],
  };
  const deps: OidcDeps = {
    getIDToken: async (a) => {
      state.audiences.push(a);
      const n = ++state.issued;
      if (opts.failAt?.includes(n)) throw new Error(`boom ${n}`);
      return jwtExpiring(state.clock, ttl, n);
    },
    setSecret: (v) => void state.secrets.push(v),
    warning: (m) => void state.warnings.push(m),
    writeToken: (_env, token, existing) => {
      const path = existing ?? "/runner/tmp/anthropic-oidc-x/identity-token";
      state.files.set(path, token);
      return path;
    },
    removeToken: (path) => void state.removed.push(path),
    now: () => state.clock,
    setTimer: (fn, ms) => {
      const t = { ms, fn, cleared: false };
      state.timers.push(t);
      return t;
    },
    clearTimer: (h) => {
      (h as { cleared: boolean }).cleared = true;
    },
  };
  /** Moves the clock to the pending timer and lets its refresh finish. */
  const fire = async () => {
    const t = state.timers.filter((x) => !x.cleared).at(-1);
    if (!t) throw new Error("no timer");
    t.cleared = true;
    state.clock += t.ms;
    t.fn();
    await new Promise((r) => setImmediate(r));
  };
  return { state, deps, fire };
}

const RULE = { ANTHROPIC_FEDERATION_RULE_ID: "fdrl_1" };

describe("provideAnthropicIdentityToken", () => {
  it("requests the Anthropic audience, masks the token and hands it over as a file, not by value", async () => {
    // Protects: the SDK gets a re-readable file; the by-value variable would go stale.
    const env: NodeJS.ProcessEnv = { ...RULE };
    const { state, deps } = harness();
    await provideAnthropicIdentityToken(env, deps);
    expect(state.audiences).toEqual(["https://api.anthropic.com"]);
    expect(state.secrets).toHaveLength(1);
    expect(env.ANTHROPIC_IDENTITY_TOKEN_FILE).toBeDefined();
    expect(state.files.get(env.ANTHROPIC_IDENTITY_TOKEN_FILE ?? "")).toBe(state.secrets[0]);
    expect(env.ANTHROPIC_IDENTITY_TOKEN).toBeUndefined();
  });

  it("does nothing without a rule id, or when another credential is already present", async () => {
    for (const env of [
      {},
      { ...RULE, ANTHROPIC_API_KEY: "k" },
      { ...RULE, ANTHROPIC_IDENTITY_TOKEN: "t" },
      { ...RULE, ANTHROPIC_IDENTITY_TOKEN_FILE: "/f" },
    ] as NodeJS.ProcessEnv[]) {
      const before = { ...env };
      const { state, deps } = harness();
      const refresher = await provideAnthropicIdentityToken(env, deps);
      refresher.stop();
      expect(state.audiences).toEqual([]);
      expect(state.timers).toEqual([]);
      expect(env).toEqual(before);
    }
  });

  it("warns and leaves the environment alone when no token can be issued", async () => {
    // Protects: review events (no id-token: write) keep working through the fallback.
    const env: NodeJS.ProcessEnv = { ...RULE };
    const { state, deps } = harness({ failAt: [1] });
    await expect(provideAnthropicIdentityToken(env, deps)).resolves.toBeDefined();
    expect(state.warnings).toHaveLength(1);
    expect(env.ANTHROPIC_IDENTITY_TOKEN_FILE).toBeUndefined();
    expect(state.timers).toEqual([]);
  });

  it("replaces the token 60 seconds before it expires, so a run longer than five minutes keeps authenticating", async () => {
    // Protects: the SDK's second exchange (after the first Anthropic token's 10 minutes) must
    // find a GitHub token that is still valid in the file.
    const env: NodeJS.ProcessEnv = { ...RULE };
    const { state, deps, fire } = harness({ tokenTtlMs: 300_000 });
    await provideAnthropicIdentityToken(env, deps);
    const file = env.ANTHROPIC_IDENTITY_TOKEN_FILE ?? "";
    const first = state.files.get(file);
    expect(state.timers[0]?.ms).toBe(240_000);

    await fire();
    const second = state.files.get(file);
    expect(second).not.toBe(first);
    expect(tokenExpiryMs(second ?? "")).toBeGreaterThan(state.clock + 200_000);
    expect(state.timers.at(-1)?.ms).toBe(240_000);
    expect(env.ANTHROPIC_IDENTITY_TOKEN_FILE).toBe(file);

    await fire();
    expect(state.issued).toBe(3);
    expect(state.secrets).toHaveLength(3);
  });

  it("keeps the old token and retries when a refresh fails, then recovers", async () => {
    // Protects: one failed refresh does not end authentication while the old token is valid.
    const env: NodeJS.ProcessEnv = { ...RULE };
    const { state, deps, fire } = harness({ failAt: [2] });
    await provideAnthropicIdentityToken(env, deps);
    const file = env.ANTHROPIC_IDENTITY_TOKEN_FILE ?? "";
    const first = state.files.get(file);
    await fire();
    expect(state.warnings).toHaveLength(1);
    expect(state.files.get(file)).toBe(first);
    expect(state.timers.at(-1)?.ms).toBe(15_000);
    await fire();
    expect(state.files.get(file)).not.toBe(first);
  });

  it("stops refreshing and removes the file when the run ends, even mid-flight", async () => {
    // Protects: the process can exit and no token stays on disk.
    const env: NodeJS.ProcessEnv = { ...RULE };
    const { state, deps } = harness();
    const refresher = await provideAnthropicIdentityToken(env, deps);
    refresher.stop();
    refresher.stop();
    expect(state.timers.every((t) => t.cleared)).toBe(true);
    expect(state.removed).toEqual([env.ANTHROPIC_IDENTITY_TOKEN_FILE]);
  });

  it("never logs the token, in warnings or anywhere else it reports", async () => {
    // Protects: a public workflow log must not contain the OIDC token.
    const env: NodeJS.ProcessEnv = { ...RULE };
    const { state, deps, fire } = harness({ failAt: [2] });
    await provideAnthropicIdentityToken(env, deps);
    await fire();
    await fire();
    expect(state.warnings.length).toBeGreaterThan(0);
    for (const w of state.warnings) {
      expect(w).not.toContain("SECRET-SIG");
      expect(w).not.toMatch(/eyJ|\.[A-Za-z0-9_-]{10,}\./);
    }
  });
});

describe("refreshDelayMs", () => {
  it("is the time to expiry minus 60 s, never less than 5 s, and 4 minutes without an exp claim", () => {
    const now = 1_700_000_000_000;
    expect(refreshDelayMs(jwtExpiring(now, 300_000, 1), now)).toBe(240_000);
    expect(refreshDelayMs(jwtExpiring(now, 30_000, 1), now)).toBe(5_000);
    expect(refreshDelayMs("not-a-jwt", now)).toBe(240_000);
  });
});

describe("with real files", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("writes the token with mode 0600 under RUNNER_TEMP, and the SDK re-reads it after a refresh", async () => {
    // Protects: the claim that identityTokenFromFile reads the file on every exchange, which
    // the refresh design depends on, and that the token is not world-readable.
    const runnerTemp = mkdtempSync(join(tmpdir(), "ro-oidc-test-"));
    dirs.push(runnerTemp);
    const env: NodeJS.ProcessEnv = { ...RULE, RUNNER_TEMP: runnerTemp };
    let n = 0;
    // Real file operations, a fake token source and manual timers.
    const timers: (() => void)[] = [];
    const refresher = await provideAnthropicIdentityToken(env, {
      getIDToken: async () => `tok-${++n}`,
      setSecret: () => undefined,
      warning: () => undefined,
      writeToken: writeTokenFile,
      removeToken: removeTokenFile,
      now: () => 0,
      setTimer: (fn) => (timers.push(fn), timers.length),
      clearTimer: () => undefined,
    });
    const file = env.ANTHROPIC_IDENTITY_TOKEN_FILE ?? "";
    expect(file.startsWith(runnerTemp)).toBe(true);
    expect(statSync(file).mode & 0o777).toBe(0o600);

    const read = identityTokenFromFile(file);
    expect(await read()).toBe("tok-1");
    timers[0]?.();
    await new Promise((r) => setImmediate(r));
    expect(await read()).toBe("tok-2");
    expect(readIdentityToken(env)).toBe("tok-2");

    refresher.stop();
    expect(existsSync(file)).toBe(false);
  });
});
