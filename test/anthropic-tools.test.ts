import type Anthropic from "@anthropic-ai/sdk";
import * as v from "valibot";
import { describe, expect, it } from "vitest";
import { generateWithMessagesAndTools } from "../src/llm/anthropic.js";
import { LlmError, type ToolHandlers } from "../src/llm/client.js";
import { ABOUT } from "./fakes.js";

type Params = Parameters<Anthropic["messages"]["create"]>[0];

const schema = v.object({ answer: v.string() });
const req = { about: ABOUT, system: "sys", user: "go", schema, schemaName: "x" };
const opts = { model: "m", effort: "high" as const, provider: "Anthropic", promptCache: true };

const toolUse = (id: string, name: string, input: unknown) => ({
  stop_reason: "tool_use",
  content: [
    { type: "text", text: "looking" },
    { type: "tool_use", id, name, input },
  ],
});
const done = (text: string) => ({ stop_reason: "end_turn", content: [{ type: "text", text }] });

/** A `messages` resource that returns scripted responses and records every request. */
function fakeMessages(responses: unknown[]) {
  const requests: Params[] = [];
  let i = 0;
  const messages = {
    create: async (p: Params) => {
      // Requests are recorded as sent: the history grows after the call.
      requests.push({ ...p, messages: [...p.messages] });
      return responses[i++];
    },
  } as unknown as Anthropic["messages"];
  return { messages, requests };
}

const tools = [
  { name: "read_file", description: "d", inputSchema: { type: "object", properties: {} } },
];

describe("generateWithMessagesAndTools", () => {
  // Protects: the loop's wire format: tools and tool_choice auto on every turn, the assistant
  // turn echoed back, one tool_result per call, and the structured answer on the last turn.
  it("runs tool calls and returns the schema-validated JSON of the turn that ends", async () => {
    const { messages, requests } = fakeMessages([
      toolUse("t1", "read_file", { path: "a" }),
      done('{"answer":"ok"}'),
    ]);
    const seen: unknown[] = [];
    const handlers: ToolHandlers = {
      read_file: async (i) => {
        seen.push(i);
        return { text: "contents" };
      },
    };
    const out = await generateWithMessagesAndTools(messages, opts, req, tools, handlers, {
      maxTurns: 5,
    });
    expect(out).toEqual({ answer: "ok" });
    expect(seen).toEqual([{ path: "a" }]);
    expect(requests).toHaveLength(2);
    for (const r of requests) {
      expect(r.tool_choice).toEqual({ type: "auto" });
      expect(r.tools).toEqual([
        { name: "read_file", description: "d", input_schema: { type: "object", properties: {} } },
      ]);
      expect(r.output_config).toMatchObject({ effort: "high", format: { type: "json_schema" } });
      expect(r).not.toHaveProperty("thinking");
    }
    const second = requests[1]?.messages ?? [];
    expect(second.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(second[1]?.content).toEqual(toolUse("t1", "read_file", { path: "a" }).content);
    expect(second[2]?.content).toEqual([
      { type: "tool_result", tool_use_id: "t1", content: "contents" },
    ]);
  });

  // Protects: an answer can be sent back once with a message, on an append-only history, and
  // never on the last turn, where the answer would be lost.
  it("sends an answer back when onAnswer returns text, except on the last turn", async () => {
    const run = async (maxTurns: number) => {
      const { messages, requests } = fakeMessages([
        done('{"answer":"early"}'),
        done('{"answer":"complete"}'),
      ]);
      const texts = ["read the rest"];
      const out = await generateWithMessagesAndTools(
        messages,
        opts,
        req,
        tools,
        {},
        {
          maxTurns,
          onAnswer: () => texts.shift(),
        },
      );
      return { out, requests };
    };
    const { out, requests } = await run(3);
    expect(out).toEqual({ answer: "complete" });
    expect(requests[1]?.messages).toEqual([
      { role: "user", content: "go" },
      { role: "assistant", content: done('{"answer":"early"}').content },
      { role: "user", content: "read the rest" },
    ]);
    expect((await run(1)).out).toEqual({ answer: "early" });
  });

  // Protects: an unknown tool, a failing handler and an error result reach the model as is_error
  // results; none of them aborts the review.
  it("answers an unknown tool, a throwing handler and an error result with is_error", async () => {
    const { messages, requests } = fakeMessages([
      {
        stop_reason: "tool_use",
        content: [
          { type: "tool_use", id: "a", name: "nope", input: {} },
          { type: "tool_use", id: "b", name: "boom", input: {} },
          { type: "tool_use", id: "c", name: "soft", input: {} },
        ],
      },
      done('{"answer":"x"}'),
    ]);
    const handlers: ToolHandlers = {
      boom: async () => {
        throw new Error("down");
      },
      soft: async () => ({ text: "budget used up", isError: true }),
    };
    await generateWithMessagesAndTools(messages, opts, req, tools, handlers, { maxTurns: 5 });
    const results = requests[1]?.messages.at(-1)?.content as {
      tool_use_id: string;
      is_error?: boolean;
      content: string;
    }[];
    expect(results.map((r) => [r.tool_use_id, r.is_error])).toEqual([
      ["a", true],
      ["b", true],
      ["c", true],
    ]);
    expect(results[1]?.content).toBe("Tool failed: down");
    // A tool name that is an Object.prototype member is not a tool.
    const proto = fakeMessages([toolUse("p", "constructor", {}), done('{"answer":"x"}')]);
    await generateWithMessagesAndTools(proto.messages, opts, req, tools, {}, { maxTurns: 5 });
    const protoResults = proto.requests[1]?.messages.at(-1)?.content as { is_error?: boolean }[];
    expect(protoResults[0]?.is_error).toBe(true);
  });

  // Protects: a model that keeps calling tools cannot run the loop forever.
  it("stops with an error after maxTurns", async () => {
    const { messages, requests } = fakeMessages(
      Array.from({ length: 10 }, () => toolUse("t", "read_file", {})),
    );
    const handlers: ToolHandlers = { read_file: async () => ({ text: "x" }) };
    await expect(
      generateWithMessagesAndTools(messages, opts, req, tools, handlers, { maxTurns: 3 }),
    ).rejects.toThrow(/did not finish within 3 turns/);
    expect(requests).toHaveLength(3);
  });

  // Protects: refusals, cut-off output and invalid JSON are errors, as without tools.
  it.each([
    [{ stop_reason: "refusal", content: [] }, "refused"],
    [{ stop_reason: "max_tokens", content: [] }, "invalid_output"],
    [done("not json at all"), "invalid_output"],
    [done('{"answer":3}'), "invalid_output"],
  ])("fails closed on %j", async (response, kind) => {
    const { messages } = fakeMessages([response]);
    const err = await generateWithMessagesAndTools(
      messages,
      opts,
      req,
      tools,
      {},
      { maxTurns: 2 },
    ).catch((e) => e);
    expect(err).toBeInstanceOf(LlmError);
    expect((err as LlmError).kind).toBe(kind);
  });
});
