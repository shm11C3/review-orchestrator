import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { resolveIdentity } from "../src/apps/action/identity.js";
import { OctokitPort } from "../src/github/octokit.js";
import { REPO } from "./fakes.js";

// GitHub hands out PKCS#1 keys.
const pem = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs1", format: "pem" })
  .toString();

const inputs = {
  githubToken: "ghs_workflow",
  appId: "42",
  appSlug: "my-reviewer",
  appPrivateKey: pem,
  owner: "acme",
  repo: "app",
};

const answer = (status: number, body: unknown) =>
  new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

/** GitHub as far as minting a token goes; records what was asked. */
function github(over: { slug?: string; installed?: boolean } = {}) {
  const calls: { route: string; auth: string; body?: unknown }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    const headers = init.headers as Record<string, string>;
    calls.push({
      route: `${init.method} ${path}`,
      auth: headers.authorization ?? "",
      ...(init.body ? { body: JSON.parse(init.body as string) } : {}),
    });
    if (path === "/app") return answer(200, { id: 42, slug: over.slug ?? "my-reviewer" });
    if (path === "/repos/acme/app/installation") {
      return over.installed === false
        ? answer(404, { message: "Not Found" })
        : answer(200, { id: 7 });
    }
    if (path === "/app/installations/7/access_tokens") {
      return answer(201, { token: "ghs_app", expires_at: "2027-01-01T00:00:00Z" });
    }
    if (path === "/installation/token") return answer(204, null);
    return answer(500, {});
  }) as unknown as typeof fetch;
  return { calls, fetch: fetchImpl };
}

describe("who the Action acts as", () => {
  it("is github-actions[bot] with the workflow token when no App is set", async () => {
    const gh = github();
    const id = await resolveIdentity(
      { ...inputs, appId: "", appSlug: "", appPrivateKey: "" },
      { setSecret: () => {}, fetch: gh.fetch },
    );
    expect(id).toMatchObject({ token: "ghs_workflow", botLogin: "github-actions[bot]" });
    expect(id.app).toBeUndefined();
    await id.revoke();
    expect(gh.calls).toEqual([]);
  });

  it("is the App, with a masked token for this repository and only the permissions needed", async () => {
    const gh = github();
    const setSecret = vi.fn<(value: string) => void>();
    const id = await resolveIdentity(inputs, { setSecret, fetch: gh.fetch });
    expect(id).toMatchObject({
      token: "ghs_app",
      botLogin: "my-reviewer[bot]",
      app: { id: 42, slug: "my-reviewer" },
    });
    expect(setSecret).toHaveBeenCalledWith("ghs_app");
    const minted = gh.calls.find((c) => c.route.endsWith("/access_tokens"));
    expect(minted?.body).toEqual({
      repositories: ["app"],
      permissions: {
        checks: "write",
        statuses: "write",
        pull_requests: "write",
        issues: "write",
        contents: "read",
        metadata: "read",
      },
    });
    await id.revoke();
    expect(gh.calls.at(-1)).toMatchObject({
      route: "DELETE /installation/token",
      auth: "token ghs_app",
    });
  });

  it("accepts a key stored on one line", async () => {
    const key = pem.replace(/\n/g, "\\n");
    const id = await resolveIdentity(
      { ...inputs, appPrivateKey: key },
      { setSecret: () => {}, fetch: github().fetch },
    );
    expect(id.token).toBe("ghs_app");
  });

  // Protects: a missing secret must not quietly switch the identity back.
  it.each([
    [{ appPrivateKey: "" }, {}, "app-private-key is empty"],
    [{ appSlug: "" }, {}, "app-slug is empty"],
    [{ appId: "abc" }, {}, "app-id must be a number"],
    [{ appPrivateKey: "secret-text" }, {}, "app-private-key is not a PEM private key"],
    [{}, { slug: "other" }, 'app-slug is "my-reviewer", but App 42 is "other"'],
    [{}, { installed: false }, "my-reviewer is not installed on acme/app"],
  ])("fails on a broken App configuration: %o %o", async (bad, over, message) => {
    const run = resolveIdentity(
      { ...inputs, ...bad },
      { setSecret: () => {}, fetch: github(over).fetch },
    );
    await expect(run).rejects.toThrow(message);
    await expect(run).rejects.not.toThrow("secret-text");
  });
});

/** A port whose requests are answered here. */
function port(app?: { id: number; slug: string }) {
  const urls: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    urls.push(url);
    return new Response(JSON.stringify({ total_count: 0, check_runs: [] }), {
      headers: {
        "content-type": "application/json",
        "x-ratelimit-resource": "core",
        "x-ratelimit-remaining": "4990",
        "x-ratelimit-limit": "5000",
      },
    });
  });
  return { p: new OctokitPort("t", undefined, app), urls };
}

describe("a port acting as an App", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // Protects: after switching to an App, updating the check run github-actions made would be
  // refused, and the run would fail.
  it("looks only at its own check runs", async () => {
    const own = port({ id: 42, slug: "my-reviewer" });
    await own.p.findCheckRun(REPO, "h1", "review-gate");
    expect(own.urls[0]).toContain("app_id=42");
    const workflow = port();
    await workflow.p.findCheckRun(REPO, "h1", "review-gate");
    expect(workflow.urls[0]).not.toContain("app_id");
  });

  it("reports the requests it sent and the budget left", async () => {
    const { p } = port();
    await p.findCheckRun(REPO, "h1", "review-gate");
    await p.findCheckRun(REPO, "h2", "review-gate");
    expect(p.usage).toEqual({ requests: 2, rest: { remaining: 4990, limit: 5000 } });
  });
});

describe("review.yml", () => {
  const text = readFileSync(".github/workflows/review.yml", "utf8");
  const wf = parse(text);

  it("gives both jobs the App, so the same identity writes and re-evaluates the gate", () => {
    for (const job of ["orchestrate", "reevaluate"]) {
      const step = wf.jobs[job].steps.at(-1);
      expect(step.with).toMatchObject({
        "app-id": "${{ inputs.app-id }}",
        "app-slug": "${{ inputs.app-slug }}",
        "app-private-key": "${{ secrets.REVIEW_APP_PRIVATE_KEY }}",
      });
    }
  });

  // Protects: an App's own reviews start workflows, unlike the workflow token's.
  it("does not re-evaluate on the App's own events", () => {
    expect(wf.jobs.reevaluate.if).toMatch(
      /^github\.event\.sender\.login != format\('\{0\}\[bot\]', inputs\.app-slug\)\s+&& \(\(.*\)\)$/s,
    );
  });
});
