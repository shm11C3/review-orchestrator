import { beforeEach, describe, expect, it, vi } from "vitest";
import { provideAnthropicIdentityToken } from "../src/apps/action/anthropic-oidc.js";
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

const deps = (impl: (a: string) => Promise<string>) => {
  const calls = { audiences: [] as string[], secrets: [] as string[], warnings: [] as string[] };
  return {
    calls,
    deps: {
      getIDToken: (a: string) => {
        calls.audiences.push(a);
        return impl(a);
      },
      setSecret: (v: string) => void calls.secrets.push(v),
      warning: (m: string) => void calls.warnings.push(m),
    },
  };
};

describe("provideAnthropicIdentityToken", () => {
  it("requests the Anthropic audience, masks the token and exposes it to the SDK", async () => {
    const env: NodeJS.ProcessEnv = { ANTHROPIC_FEDERATION_RULE_ID: "fdrl_1" };
    const { calls, deps: d } = deps(async () => "jwt-1");
    await provideAnthropicIdentityToken(env, d);
    expect(calls.audiences).toEqual(["https://api.anthropic.com"]);
    expect(calls.secrets).toEqual(["jwt-1"]);
    expect(env.ANTHROPIC_IDENTITY_TOKEN).toBe("jwt-1");
  });

  it("does nothing without a rule id, or when another credential is already present", async () => {
    for (const env of [
      {},
      { ANTHROPIC_FEDERATION_RULE_ID: "r", ANTHROPIC_API_KEY: "k" },
      { ANTHROPIC_FEDERATION_RULE_ID: "r", ANTHROPIC_IDENTITY_TOKEN: "t" },
      { ANTHROPIC_FEDERATION_RULE_ID: "r", ANTHROPIC_IDENTITY_TOKEN_FILE: "/f" },
    ] as NodeJS.ProcessEnv[]) {
      const before = { ...env };
      const { calls, deps: d } = deps(async () => "jwt");
      await provideAnthropicIdentityToken(env, d);
      expect(calls.audiences).toEqual([]);
      expect(env).toEqual(before);
    }
  });

  it("warns and leaves the environment alone when no token can be issued", async () => {
    const env: NodeJS.ProcessEnv = { ANTHROPIC_FEDERATION_RULE_ID: "fdrl_1" };
    const { calls, deps: d } = deps(async () => {
      throw new Error("Unable to get ACTIONS_ID_TOKEN_REQUEST_URL");
    });
    await expect(provideAnthropicIdentityToken(env, d)).resolves.toBeUndefined();
    expect(calls.warnings).toHaveLength(1);
    expect(env.ANTHROPIC_IDENTITY_TOKEN).toBeUndefined();
  });
});
