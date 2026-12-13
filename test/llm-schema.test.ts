import { describe, expect, it } from "vitest";
import { extractJson, outputJsonSchema } from "../src/llm/client.js";
import { triageOutputSchema } from "../src/triage/index.js";

describe("outputJsonSchema", () => {
  it("turns a valibot schema into a plain JSON Schema object for structured outputs", () => {
    const schema = outputJsonSchema(triageOutputSchema);
    expect(schema).not.toHaveProperty("$schema");
    expect(schema).toMatchObject({
      type: "object",
      properties: {
        proposed_level: { type: "string" },
        reasons: { type: "array", items: { type: "string" } },
        confidence: { type: "number" },
        requires_maintainer: { type: "boolean" },
      },
    });
    expect(new Set(schema.required as string[])).toEqual(
      new Set(["proposed_level", "reasons", "confidence", "requires_maintainer"]),
    );
  });
});

describe("extractJson", () => {
  it("reads JSON wrapped in a code fence or prose", () => {
    expect(extractJson('Here:\n```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(extractJson('Result {"a":[1,2]} done')).toEqual({ a: [1, 2] });
  });
});
