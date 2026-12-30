import { existsSync, readFileSync } from "node:fs";
import * as v from "valibot";
import { describe, expect, it } from "vitest";
import {
  ClaudeCodeClient,
  claudeCodeEnv,
  type CommandResult,
  type RunCommand,
} from "../src/llm/claude-code.js";
import type { LlmTool } from "../src/llm/client.js";
import { createLlmClient } from "../src/llm/index.js";
import { NotOwnWork, OwnWork } from "../src/llm/own-work.js";
import { serveTools } from "../src/llm/tool-server.js";
import { FakeGitHub, REPO } from "./fakes.js";

const HEAD = "a".repeat(40);
const WORK = { repo: REPO, number: 1, headSha: HEAD };
function ownPull() {
  const gh = new FakeGitHub();
  gh.addPr(1, [], { headSha: HEAD });
  gh.commits.set(1, [{ sha: HEAD, authorLogin: "alice", verified: true, message: "" }]);
  return gh;
}
const own = await OwnWork.verify(ownPull(), WORK);

const schema = v.object({ answer: v.string() });
const req = { about: WORK, system: "sys", user: "go", schema, schemaName: "x" };
const config = { adapter: "claude-code" as const, model: "m", max_patch_chars: 1 };
const tools: LlmTool[] = [
  { name: "read_file", description: "d", inputSchema: { type: "object", properties: {} } },
];

const ok = (fields: Record<string, unknown>): CommandResult => ({
  code: 0,
  stderr: "",
  stdout: JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    session_id: "s1",
    num_turns: 1,
    ...fields,
  }),
});

type Call = { args: string[]; cwd: string; stdin: string; env: Record<string, unknown> };

/** A `claude` that answers with scripted results and records how it was called. */
function fakeClaude(results: (CommandResult | ((c: Call) => Promise<CommandResult>))[]) {
  const calls: Call[] = [];
  const run: RunCommand = async (args, opts) => {
    const call = { args, ...opts };
    calls.push(call);
    const r = results[calls.length - 1];
    if (!r) throw new Error("no result scripted");
    return typeof r === "function" ? r(call) : r;
  };
  return { run, calls };
}
const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

/** What Claude Code does with `--mcp-config`: a JSON-RPC call to the server named there. */
async function rpc(call: Call, method: string, params: Record<string, unknown> = {}) {
  const file = after(call.args, "--mcp-config") as string;
  const { review } = JSON.parse(readFileSync(file, "utf8")).mcpServers;
  const res = await fetch(review.url, {
    method: "POST",
    headers: { ...review.headers, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return ((await res.json()) as { result: Record<string, unknown> }).result;
}

async function kind(r: CommandResult) {
  const { run } = fakeClaude([r]);
  return new ClaudeCodeClient(own, config, {}, run).generateJson(req).then(
    () => "none",
    (e: { kind?: string }) => e.kind,
  );
}

describe("ClaudeCodeClient", () => {
  // Protects: a pull request's text reaches a Claude Code without its own tools, settings or
  // MCP servers, in an empty directory that is removed afterwards.
  it("runs without built-in tools, settings and other MCP servers", async () => {
    const { run, calls } = fakeClaude([ok({ structured_output: { answer: "ok" } })]);
    const out = await new ClaudeCodeClient(
      own,
      { ...config, effort: "high" },
      {},
      run,
    ).generateJson(req);
    expect(out).toEqual({ answer: "ok" });
    const { args, stdin, cwd } = calls[0] as Call;
    expect(after(args, "--tools")).toBe("");
    expect(after(args, "--setting-sources")).toBe("");
    expect(after(args, "--permission-mode")).toBe("dontAsk");
    expect(after(args, "--effort")).toBe("high");
    expect(args).toContain("--strict-mcp-config");
    expect(args).toContain("--no-session-persistence");
    expect(args).not.toContain("--allowedTools");
    expect(stdin).toBe("go");
    expect(existsSync(cwd)).toBe(false);
  });

  // Protects: the plan login is used. `claude -p` takes an API key over it whenever one is
  // set, and the orchestrator's own secrets have no business in the model's process.
  it("removes other Claude credentials and the orchestrator's secrets", () => {
    const env = claudeCodeEnv({
      PATH: "/bin",
      ANTHROPIC_API_KEY: "k",
      CLAUDE_CODE_USE_BEDROCK: "1",
      CLAUDE_CODE_OAUTH_TOKEN: "t",
      GITHUB_TOKEN: "g",
      AWS_SECRET_ACCESS_KEY: "a",
    });
    expect(env).toMatchObject({ PATH: "/bin", CLAUDE_CODE_OAUTH_TOKEN: "t" });
    for (const name of [
      "ANTHROPIC_API_KEY",
      "CLAUDE_CODE_USE_BEDROCK",
      "GITHUB_TOKEN",
      "AWS_SECRET_ACCESS_KEY",
    ]) {
      expect(env).not.toHaveProperty(name);
    }
  });

  // Protects: the model reaches the review's own handlers, so budgets and the evidence check
  // work as with the API clients.
  it("serves the tools to Claude Code while it runs", async () => {
    const seen: unknown[] = [];
    const { run } = fakeClaude([
      async (call) => {
        expect(after(call.args, "--allowedTools")).toBe("mcp__review__read_file");
        expect(await rpc(call, "tools/list")).toMatchObject({ tools: [{ name: "read_file" }] });
        const r = await rpc(call, "tools/call", { name: "read_file", arguments: { path: "a" } });
        expect(r).toEqual({ content: [{ type: "text", text: "contents" }], isError: false });
        return ok({ structured_output: { answer: "read" } });
      },
    ]);
    const handlers = {
      read_file: async (i: unknown) => {
        seen.push(i);
        return { text: "contents" };
      },
    };
    const client = new ClaudeCodeClient(own, config, {}, run);
    const out = await client.generateJsonWithTools(req, tools, handlers, { maxTurns: 5 });
    expect(out).toEqual({ answer: "read" });
    expect(seen).toEqual([{ path: "a" }]);
  });

  // Protects: the reminder about unread files reaches the same conversation, once.
  it("sends an answer back into the same session when onAnswer returns text", async () => {
    const { run, calls } = fakeClaude([
      ok({ structured_output: { answer: "early" } }),
      ok({ structured_output: { answer: "complete" } }),
    ]);
    const texts = ["read the rest"];
    const out = await new ClaudeCodeClient(own, config, {}, run).generateJsonWithTools(
      req,
      tools,
      {},
      { maxTurns: 5, onAnswer: () => texts.shift() },
    );
    expect(out).toEqual({ answer: "complete" });
    expect(calls.map((c) => c.stdin)).toEqual(["go", "read the rest"]);
    expect(calls[0]?.args).not.toContain("--no-session-persistence");
    expect(after(calls[1]?.args ?? [], "--resume")).toBe("s1");
  });

  // Protects: a used-up plan or a missing login makes the reviewer unavailable, never an
  // approval; an answer without the structure is no answer either.
  it("reports failures by kind", async () => {
    expect(await kind(ok({ is_error: true, result: "You've hit your limit" }))).toBe("unavailable");
    expect(await kind({ code: 1, stdout: "", stderr: "boom" })).toBe("unavailable");
    expect(await kind(ok({ is_error: true, subtype: "error_max_turns" }))).toBe("invalid_output");
    expect(await kind(ok({ result: "prose only" }))).toBe("invalid_output");
  });
});

describe("OwnWork", () => {
  // Protects: a personal plan never works on someone else's contribution. Each case must fail
  // without any setting saying so.
  it.each<[string, (gh: FakeGitHub) => void]>([
    ["another author", (gh) => void (gh.viewer = { login: "bob", type: "User" })],
    ["a bot's token", (gh) => void (gh.viewer = { login: "alice", type: "Bot" })],
    [
      "another person's commit",
      (gh) =>
        gh.commits.get(1)?.unshift({
          sha: "b".repeat(40),
          authorLogin: "mallory",
          verified: true,
          message: "",
        }),
    ],
    [
      "a commit without an account",
      (gh) =>
        gh.commits.get(1)?.unshift({
          sha: "b".repeat(40),
          authorLogin: null,
          verified: true,
          message: "",
        }),
    ],
    ["another head", (gh) => void ((gh.commits.get(1) ?? [])[0]!.sha = "c".repeat(40))],
    ["no commits", (gh) => void gh.commits.set(1, [])],
  ])("gives no proof for %s", async (_name, change) => {
    const gh = ownPull();
    change(gh);
    await expect(OwnWork.verify(gh, WORK)).rejects.toThrow(NotOwnWork);
  });

  it("gives no proof when GitHub does not say whose token it is", async () => {
    const gh = ownPull();
    gh.viewer = null;
    await expect(OwnWork.verify(gh, WORK)).rejects.toThrow(/not accessible/);
  });

  it("accepts the commits Claude Code made for the owner", async () => {
    const gh = ownPull();
    gh.commits
      .get(1)
      ?.unshift({ sha: "b".repeat(40), authorLogin: "claude", verified: true, message: "" });
    await expect(OwnWork.verify(gh, WORK)).resolves.toBeInstanceOf(OwnWork);
  });

  // Protects: the contract holds at run time too, where a cast or a look-alike would pass
  // the types.
  it("lets no client be made without a real proof", () => {
    expect(() => createLlmClient(config, {})).toThrow(NotOwnWork);
    for (const fake of [undefined, {}, Object.create(OwnWork.prototype)]) {
      expect(() => new ClaudeCodeClient(fake as OwnWork, config, {})).toThrow(NotOwnWork);
    }
  });

  // Protects: a proof for one pull request is not used for another, or for a later push. The
  // client itself refuses, so a caller that forgets to check cannot start the program.
  it("sends nothing about another pull request or commit", async () => {
    let started = 0;
    const run = async () => {
      started++;
      throw new Error("started");
    };
    const client = new ClaudeCodeClient(own, config, {}, run);
    for (const about of [
      { ...WORK, number: 2 },
      { ...WORK, headSha: "b".repeat(40) },
      { ...WORK, repo: { owner: "acme", repo: "other" } },
    ]) {
      const other = { ...req, about };
      await expect(client.generateJson(other)).rejects.toThrow(NotOwnWork);
      await expect(client.generateJsonWithTools(other, tools, {}, { maxTurns: 1 })).rejects.toThrow(
        NotOwnWork,
      );
    }
    expect(started).toBe(0);
    await expect(client.generateJson(req)).rejects.toThrow(/started/);
  });
});

describe("serveTools", () => {
  // Protects: another program on the machine cannot call the tools without the token.
  it("refuses a request without the token", async () => {
    const server = await serveTools(tools, {});
    try {
      const res = await fetch(server.url, { method: "POST", body: "{}" });
      expect(res.status).toBe(401);
    } finally {
      await server.close();
    }
  });

  // Protects: an unknown tool and a throwing handler are answers the model can act on.
  it("answers an unknown tool and a failing handler with an error result", async () => {
    const server = await serveTools(tools, {
      boom: async () => {
        throw new Error("down");
      },
    });
    const call = async (name: string) => {
      const res = await fetch(server.url, {
        method: "POST",
        headers: { authorization: server.authorization },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name } }),
      });
      return (await res.json()) as { result: { isError: boolean; content: { text: string }[] } };
    };
    try {
      expect((await call("nope")).result.isError).toBe(true);
      expect((await call("boom")).result.content[0]?.text).toBe("Tool failed: down");
    } finally {
      await server.close();
    }
  });
});
