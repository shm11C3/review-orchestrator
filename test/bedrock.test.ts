import { describe, expect, it } from "vitest";
import { BedrockClient } from "../src/llm/bedrock.js";
import { LlmError } from "../src/llm/client.js";
import { loadPolicy } from "../src/policy/load.js";
import { triageOutputSchema } from "../src/triage/index.js";
import { POLICY_YAML } from "./policy-fixture.js";
import { ABOUT } from "./fakes.js";

const config = {
  adapter: "bedrock" as const,
  model: "anthropic.claude-opus-5-5",
  max_patch_chars: 1000,
};
const KEYS = {
  AWS_ACCESS_KEY_ID: "AKIDEXAMPLE",
  AWS_SECRET_ACCESS_KEY: "secret",
  AWS_SESSION_TOKEN: "token",
};

function fakeBedrock(reply: unknown, status = 200) {
  const calls: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    calls.push({ url: req.url, headers: req.headers, body: JSON.parse(await req.text()) });
    return new Response(JSON.stringify(reply), {
      status,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

const message = (text: string, stop = "end_turn") => ({
  id: "msg_1",
  type: "message",
  role: "assistant",
  model: "anthropic.claude-opus-5-5",
  content: [{ type: "text", text }],
  stop_reason: stop,
  stop_sequence: null,
  usage: { input_tokens: 1, output_tokens: 1 },
});

describe("BedrockClient tool loop", () => {
  // Protects: the real SDK serializes the loop as the Messages API wants it: tools with
  // tool_choice auto and the output format on each request, the tool_use turn echoed back,
  // then a tool_result block with the tool's text.
  it("sends tools, runs the call and returns the JSON of the final turn", async () => {
    const bodies: Record<string, unknown>[] = [];
    const replies = [
      {
        ...message("", "tool_use"),
        content: [{ type: "tool_use", id: "tu_1", name: "read_file", input: { path: "a.ts" } }],
      },
      message(
        JSON.stringify({
          proposed_level: "L1",
          reasons: [],
          confidence: 0.5,
          requires_maintainer: false,
        }),
      ),
    ];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(await new Request(input, init).text()));
      return new Response(JSON.stringify(replies[bodies.length - 1]), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    const client = new BedrockClient(config, { ...KEYS, AWS_REGION: "us-east-1" }, fetchImpl);
    const out = await client.generateJsonWithTools(
      { about: ABOUT, system: "s", user: "u", schema: triageOutputSchema, schemaName: "triage" },
      [{ name: "read_file", description: "d", inputSchema: { type: "object", properties: {} } }],
      { read_file: async () => ({ text: "file text" }) },
      { maxTurns: 4 },
    );
    expect(out).toEqual({
      proposed_level: "L1",
      reasons: [],
      confidence: 0.5,
      requires_maintainer: false,
    });
    expect(bodies).toHaveLength(2);
    for (const b of bodies) {
      expect(b).toMatchObject({
        tool_choice: { type: "auto" },
        tools: [{ name: "read_file" }],
        output_config: { format: { type: "json_schema" } },
      });
    }
    const sent = bodies[1]?.messages as { role: string; content: unknown }[];
    const last = sent[sent.length - 1];
    expect(last).toEqual({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "tu_1", content: "file text" }],
    });
  });
});

describe("BedrockClient", () => {
  it("needs a region from the policy or the environment", () => {
    expect(() => new BedrockClient(config, KEYS)).toThrow(LlmError);
    expect(() => new BedrockClient({ ...config, region: "us-east-1" }, KEYS)).not.toThrow();
    expect(() => new BedrockClient(config, { ...KEYS, AWS_REGION: "us-west-2" })).not.toThrow();
  });

  it("signs a structured-output Messages request to bedrock-mantle with the OIDC credentials", async () => {
    const { calls, fetchImpl } = fakeBedrock(
      message(
        JSON.stringify({
          proposed_level: "L2",
          reasons: ["x"],
          confidence: 0.5,
          requires_maintainer: false,
        }),
      ),
    );
    const client = new BedrockClient(config, { ...KEYS, AWS_REGION: "us-east-1" }, fetchImpl);
    const out = await client.generateJson({
      about: ABOUT,
      system: "s",
      user: "u",
      schema: triageOutputSchema,
      schemaName: "triage",
    });
    expect(out).toEqual({
      proposed_level: "L2",
      reasons: ["x"],
      confidence: 0.5,
      requires_maintainer: false,
    });
    expect(calls[0]?.url).toBe("https://bedrock-mantle.us-east-1.api.aws/anthropic/v1/messages");
    expect(calls[0]?.headers.get("authorization")).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\//,
    );
    expect(calls[0]?.headers.get("x-amz-security-token")).toBe("token");
    expect(calls[0]?.body).toMatchObject({
      model: "anthropic.claude-opus-5-5",
      output_config: { format: { type: "json_schema" } },
    });
  });

  it("prefers a Bedrock API key (bearer token) when one is set", async () => {
    const { calls, fetchImpl } = fakeBedrock(
      message(
        JSON.stringify({
          proposed_level: "L1",
          reasons: [],
          confidence: 1,
          requires_maintainer: false,
        }),
      ),
    );
    const client = new BedrockClient(
      { ...config, region: "eu-west-1" },
      { ...KEYS, AWS_BEARER_TOKEN_BEDROCK: "bedrock-key" },
      fetchImpl,
    );
    await client.generateJson({
      about: ABOUT,
      system: "s",
      user: "u",
      schema: triageOutputSchema,
      schemaName: "t",
    });
    expect(calls[0]?.headers.get("authorization")).toBe("Bearer bedrock-key");
  });

  it("maps refusals and access errors to LlmError", async () => {
    const refused = fakeBedrock(message("{}", "refusal"));
    await expect(
      new BedrockClient(
        config,
        { ...KEYS, AWS_REGION: "us-east-1" },
        refused.fetchImpl,
      ).generateJson({
        about: ABOUT,
        system: "s",
        user: "u",
        schema: triageOutputSchema,
        schemaName: "t",
      }),
    ).rejects.toMatchObject({ kind: "refused" });
    const denied = fakeBedrock(
      { type: "error", error: { type: "permission_error", message: "no" } },
      403,
    );
    await expect(
      new BedrockClient(
        config,
        { ...KEYS, AWS_REGION: "us-east-1" },
        denied.fetchImpl,
      ).generateJson({
        about: ABOUT,
        system: "s",
        user: "u",
        schema: triageOutputSchema,
        schemaName: "t",
      }),
    ).rejects.toMatchObject({ kind: "config" });
  });
});

describe("policy", () => {
  it("accepts bedrock for triage and reviewers, with no secret in the policy", () => {
    const yaml = POLICY_YAML.replace(
      /triage:\n {2}adapter: openai-compatible\n(?: {2}.*\n)+?(?=reviewers:)/,
      "triage:\n  adapter: bedrock\n  model: anthropic.claude-haiku-5-5\n  region: us-east-1\n",
    ).replace(
      "  self:\n    adapter: anthropic\n    model: claude-opus-5-5\n",
      "  self:\n    adapter: bedrock\n    model: anthropic.claude-opus-5-5\n",
    );
    const { policy } = loadPolicy(yaml, {});
    expect(policy.triage).toMatchObject({ adapter: "bedrock", region: "us-east-1" });
    expect(policy.reviewers.self).toMatchObject({ adapter: "bedrock" });
  });
});
