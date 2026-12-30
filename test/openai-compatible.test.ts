import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import * as v from "valibot";
import { describe, expect, it } from "vitest";
import type { JsonRequest, LlmTool, ToolHandlers } from "../src/llm/client.js";
import { OpenAiCompatibleClient, patientFetch } from "../src/llm/openai-compatible.js";
import type { LlmConfig } from "../src/policy/schema.js";
import { ABOUT } from "./fakes.js";

type Config = Extract<LlmConfig, { adapter: "openai-compatible" }>;
type Body = Record<string, unknown> & { messages: Record<string, unknown>[] };

const config = (over: Partial<Config> = {}): Config => ({
  adapter: "openai-compatible",
  base_url: "http://127.0.0.1:8080/v1",
  model: "m",
  tool_calls: true,
  max_patch_chars: 1000,
  ...over,
});
const req: JsonRequest<{ answer: string }> = {
  about: ABOUT,
  system: "s",
  user: "u",
  schema: v.object({ answer: v.string() }),
  schemaName: "x",
};
const TOOLS: LlmTool[] = [{ name: "read", description: "d", inputSchema: { type: "object" } }];
const calls = (...args: unknown[]) => ({
  content: null,
  reasoning_content: "thinking",
  tool_calls: args.map((a, i) => ({
    id: `c${i}`,
    type: "function",
    function: { name: "read", arguments: a },
  })),
});
const DONE = { content: '{"answer":"ok"}' };

/** Answers in order, and keeps what was sent. */
function server(...answers: { message: unknown; prompt?: number }[]) {
  const bodies: Body[] = [];
  const headers: Record<string, string>[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(init.body as string) as Body);
    headers.push(init.headers as Record<string, string>);
    const a = answers[bodies.length - 1];
    if (!a) throw new Error("no more answers");
    return Response.json({
      choices: [{ message: a.message, finish_reason: "stop" }],
      ...(a.prompt ? { usage: { prompt_tokens: a.prompt, completion_tokens: 10 } } : {}),
    });
  }) as unknown as typeof fetch;
  return { bodies, headers, fetchImpl };
}
function reader() {
  const seen: unknown[] = [];
  const handlers: ToolHandlers = {
    read: async (input) => {
      seen.push(input);
      return { text: `result ${seen.length}` };
    },
  };
  return { seen, handlers };
}
const run = (
  s: ReturnType<typeof server>,
  handlers: ToolHandlers,
  over: Partial<Config> = {},
  budget = { maxTurns: 5 } as { maxTurns: number; onAnswer?: () => string | undefined },
) => {
  const client = new OpenAiCompatibleClient(config(over), {}, s.fetchImpl);
  if (!client.generateJsonWithTools) throw new Error("no tools");
  return client.generateJsonWithTools(req, TOOLS, handlers, budget);
};

describe("openai-compatible reviewer with tools", () => {
  // Protects: a policy written before ADR 0034 keeps its behavior.
  it("offers tools only when the policy says the model can call them", () => {
    expect(
      new OpenAiCompatibleClient(config({ tool_calls: false }), {}).generateJsonWithTools,
    ).toBeUndefined();
  });

  it("runs the calls and sends their results back, without asking for JSON output", async () => {
    // One server sends arguments as text, another as an object.
    const s = server({ message: calls('{"path":"a"}', { path: "b" }) }, { message: DONE });
    const { seen, handlers } = reader();
    await expect(run(s, handlers)).resolves.toEqual({ answer: "ok" });
    expect(seen).toEqual([{ path: "a" }, { path: "b" }]);
    expect(s.bodies[0]).toMatchObject({ tool_choice: "auto" });
    expect(s.bodies.every((b) => b.response_format === undefined)).toBe(true);
    const sent = s.bodies[1]?.messages.slice(2);
    expect(sent).toMatchObject([
      {
        role: "assistant",
        reasoning_content: "thinking",
        tool_calls: [{ id: "c0" }, { id: "c1" }],
      },
      { role: "tool", tool_call_id: "c0", content: "result 1" },
      { role: "tool", tool_call_id: "c1", content: "result 2" },
    ]);
  });

  it("tells the model about a bad call instead of failing", async () => {
    const message = calls("{not json");
    message.tool_calls.push({
      id: "c9",
      type: "function",
      function: { name: "constructor", arguments: "{}" },
    });
    const s = server({ message }, { message: DONE });
    const { seen, handlers } = reader();
    await run(s, handlers);
    expect(seen).toEqual([]);
    expect(s.bodies[1]?.messages.slice(3).map((m) => m.content)).toEqual([
      "The arguments are not valid JSON.",
      'Unknown tool "constructor".',
    ]);
  });

  it("asks once more, with JSON output and no tools, when the answer is not JSON", async () => {
    const s = server({ message: { content: "Looks fine." } }, { message: DONE });
    await expect(run(s, reader().handlers)).resolves.toEqual({ answer: "ok" });
    expect(s.bodies[1]).toMatchObject({
      tool_choice: "none",
      response_format: { type: "json_object" },
    });
    expect(s.bodies[1]?.messages.at(-1)?.content).toMatch(/^That answer cannot be used: .*no JSON/);
  });

  it("stops after maxTurns requests, the last without tools", async () => {
    const s = server({ message: calls("{}") }, { message: calls("{}") }, { message: DONE });
    await expect(run(s, reader().handlers, {}, { maxTurns: 3 })).resolves.toEqual({ answer: "ok" });
    expect(s.bodies.map((b) => b.tool_choice)).toEqual(["auto", "auto", "none"]);
  });

  it("sends the follow-up of an answer back to the model", async () => {
    const s = server({ message: DONE }, { message: { content: '{"answer":"second"}' } });
    const follow = ["read the rest"];
    await expect(
      run(s, reader().handlers, {}, { maxTurns: 5, onAnswer: () => follow.shift() }),
    ).resolves.toEqual({ answer: "second" });
    expect(s.bodies[1]?.messages.at(-1)).toEqual({ role: "user", content: "read the rest" });
  });

  // Protects: a file counts as read once its tool ran, so the tool must not run when the
  // result would push the start of the review out of the context.
  it("does not run a call whose result may not fit the context", async () => {
    const over = { context_tokens: 64_000, max_output_tokens: 8_000 };
    const s = server({ message: calls("{}"), prompt: 40_000 }, { message: DONE });
    const { seen, handlers } = reader();
    const asked: number[] = [];
    await run(s, handlers, over, {
      maxTurns: 5,
      onAnswer: () => {
        asked.push(1);
        return undefined;
      },
    });
    expect(seen).toEqual([]);
    expect(s.bodies[1]?.messages.at(-1)?.content).toMatch(/not read/);

    const roomy = server({ message: calls("{}"), prompt: 20_000 }, { message: DONE });
    await run(roomy, handlers, over);
    expect(seen).toHaveLength(1);
  });

  it("refuses an answer to a prompt that the server cut", async () => {
    const s = server({ message: DONE, prompt: 4_096 });
    const client = new OpenAiCompatibleClient(config({ context_tokens: 64_000 }), {}, s.fetchImpl);
    await expect(client.generateJson({ ...req, user: "x".repeat(100_000) })).rejects.toThrow(
      /read only 4096 tokens/,
    );
  });

  it("sends the turns of one review to one instance on Cloudflare only", async () => {
    const base_url = "https://api.cloudflare.com/client/v4/accounts/a/ai/v1";
    const s = server({ message: calls("{}") }, { message: DONE });
    await run(s, reader().handlers, { base_url });
    const ids = s.headers.map((h) => h["x-session-affinity"]);
    expect(ids[0]).toBeTruthy();
    expect(ids[1]).toBe(ids[0]);
    const local = server({ message: DONE });
    await run(local, reader().handlers);
    expect(local.headers[0]).not.toHaveProperty("x-session-affinity");
  });
});

describe("openai-compatible requests", () => {
  it("sends a key only when the policy names one, and fails when it is not set", async () => {
    const s = server({ message: DONE }, { message: DONE });
    await new OpenAiCompatibleClient(config(), {}, s.fetchImpl).generateJson(req);
    const keyed = config({ api_key_secret: "K", reasoning_effort: "low" });
    await new OpenAiCompatibleClient(keyed, { K: "k" }, s.fetchImpl).generateJson(req);
    expect(s.headers.map((h) => h.authorization)).toEqual([undefined, "Bearer k"]);
    expect(s.bodies.map((b) => b.reasoning_effort)).toEqual([undefined, "low"]);
    expect(() => new OpenAiCompatibleClient(keyed, {})).toThrow(/K is not set/);
  });

  // Protects: the worker waits for the local server to come back instead of failing the job.
  it("names a refused connection", async () => {
    const probe = createServer();
    await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
    const { port } = probe.address() as AddressInfo;
    await new Promise((r) => probe.close(r));
    const base_url = `http://127.0.0.1:${port}/v1`;
    for (const over of [{}, { timeout_seconds: 5 }]) {
      const client = new OpenAiCompatibleClient(config({ base_url, ...over }), {});
      await expect(client.generateJson(req)).rejects.toThrow(/ECONNREFUSED/);
    }
  });

  it("posts and reads over a real connection with a long timeout", async () => {
    const http = createServer((r, res) => {
      let body = "";
      r.on("data", (d: Buffer) => (body += d.toString()));
      r.on("end", () => {
        res.writeHead(r.headers["x-a"] === "1" ? 201 : 500);
        res.end(`${r.method} ${body}`);
      });
    });
    await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
    const { port } = http.address() as AddressInfo;
    const res = await patientFetch(`http://127.0.0.1:${port}/`, {
      method: "POST",
      headers: { "x-a": "1" },
      body: "日本",
    });
    expect([res.status, await res.text()]).toEqual([201, "POST 日本"]);
    await new Promise((r) => http.close(r));
  });
});
