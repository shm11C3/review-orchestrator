import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type ClaudeAuthCheckDeps,
  DEFAULT_CHECK_MODEL,
  decodeJwtClaims,
  runClaudeAuthCheck,
} from "../src/apps/action/anthropic-check.js";

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const SECRET_SIGNATURE = "sig-must-not-leak";
const claims = {
  sub: "repo:o/r:environment:review-orchestrator",
  aud: "https://api.anthropic.com",
  environment: "review-orchestrator",
  workflow_ref: "o/r/.github/workflows/review-orchestrator.yml@refs/heads/main",
  repository: "o/r",
  repository_id: "42",
  repository_owner: "o",
  repository_owner_id: "7",
  jti: "not-in-the-logged-list",
};
const jwt = `${b64({ alg: "RS256" })}.${b64(claims)}.${SECRET_SIGNATURE}`;

function setup(over: Partial<ClaudeAuthCheckDeps> = {}) {
  const out = { info: [] as string[], failed: [] as string[], counted: [] as string[] };
  const deps: ClaudeAuthCheckDeps = {
    provideToken: async (env) => {
      env.ANTHROPIC_IDENTITY_TOKEN = jwt;
    },
    countTokens: async (model) => {
      out.counted.push(model);
      return 8;
    },
    info: (m) => void out.info.push(m),
    setFailed: (m) => void out.failed.push(m),
    ...over,
  };
  return { out, deps };
}

describe("runClaudeAuthCheck", () => {
  it("logs the non-secret claims but never the token or its other claims", async () => {
    // Protects: the log of a public workflow run must not reveal the OIDC token.
    const { out, deps } = setup();
    await runClaudeAuthCheck({ ANTHROPIC_FEDERATION_RULE_ID: "r" }, deps);
    const log = out.info.join("\n");
    expect(log).toContain(`sub: "repo:o/r:environment:review-orchestrator"`);
    expect(log).toContain(`environment: "review-orchestrator"`);
    expect(log).toContain(`repository_owner_id: "7"`);
    expect(log).toContain("ref: null");
    expect(log).not.toContain(jwt);
    expect(log).not.toContain(SECRET_SIGNATURE);
    expect(log).not.toContain("jti");
  });

  it("reads the claims from the token file the Action keeps fresh", async () => {
    // Protects: the claims log still works now that the token is no longer passed by value.
    const dir = mkdtempSync(join(tmpdir(), "ro-check-"));
    try {
      writeFileSync(join(dir, "t"), jwt);
      const { out, deps } = setup({
        provideToken: async (env) => {
          env.ANTHROPIC_IDENTITY_TOKEN_FILE = join(dir, "t");
        },
      });
      await runClaudeAuthCheck({ ANTHROPIC_FEDERATION_RULE_ID: "r" }, deps);
      expect(out.info.join("\n")).toContain(`repository_id: "42"`);
      expect(out.info.join("\n")).not.toContain(SECRET_SIGNATURE);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stops the token refresher when the check ends, success or failure", async () => {
    // Protects: the timer and token file do not outlive the check step.
    let stops = 0;
    const provideToken = async () => ({ stop: () => void stops++ });
    await runClaudeAuthCheck({}, setup({ provideToken }).deps);
    await runClaudeAuthCheck(
      {},
      setup({
        provideToken,
        countTokens: async () => {
          throw new Error("x");
        },
      }).deps,
    );
    expect(stops).toBe(2);
  });

  it("on success, counts tokens on the default model and reports federation", async () => {
    // Protects: the check is the free endpoint on a cheap model and says which credential won.
    const { out, deps } = setup();
    await runClaudeAuthCheck({ ANTHROPIC_FEDERATION_RULE_ID: "r" }, deps);
    expect(out.counted).toEqual([DEFAULT_CHECK_MODEL]);
    expect(out.failed).toEqual([]);
    expect(out.info.at(-1)).toMatch(/Claude auth OK.*workload identity federation/);
  });

  it("uses ANTHROPIC_CHECK_MODEL when set", async () => {
    const { out, deps } = setup();
    await runClaudeAuthCheck({ ANTHROPIC_CHECK_MODEL: "claude-x" }, deps);
    expect(out.counted).toEqual(["claude-x"]);
  });

  it("reports an API key as the credential source and skips the OIDC token", async () => {
    // Protects: a leftover ANTHROPIC_API_KEY is visible, since it outranks federation.
    let asked = false;
    const { out, deps } = setup({
      provideToken: async () => {
        asked = true;
      },
    });
    await runClaudeAuthCheck({ ANTHROPIC_API_KEY: "k" }, deps);
    expect(asked).toBe(false);
    expect(out.info.at(-1)).toContain("API key");
    expect(out.failed).toEqual([]);
  });

  it("on failure, fails the step with the error and the list of hints", async () => {
    // Protects: an authentication_error with no reason still tells the adopter where to look.
    const { out, deps } = setup({
      countTokens: async () => {
        throw new Error("authentication_error");
      },
    });
    await runClaudeAuthCheck({ ANTHROPIC_FEDERATION_RULE_ID: "r" }, deps);
    expect(out.failed).toHaveLength(1);
    const msg = out.failed[0] ?? "";
    expect(msg).toContain("authentication_error");
    for (const hint of ["environment", "workflow_ref", "workspace", "id-token: write"]) {
      expect(msg).toContain(hint);
    }
    expect(msg).not.toContain(jwt);
  });
});

describe("decodeJwtClaims", () => {
  it("returns null for anything that is not a JWT instead of throwing", () => {
    expect(decodeJwtClaims("nope")).toBeNull();
    expect(decodeJwtClaims("a.!!!.c")).toBeNull();
    expect(decodeJwtClaims(jwt)?.repository_id).toBe("42");
  });
});
