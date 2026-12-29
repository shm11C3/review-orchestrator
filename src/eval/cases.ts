import * as v from "valibot";

const sha = v.pipe(v.string(), v.regex(/^[0-9a-f]{40}$/, "must be a full commit SHA"));
const nonEmpty = v.pipe(v.string(), v.minLength(1));

/** A problem a good review of the case should report. */
const expectedSchema = v.strictObject({
  id: nonEmpty,
  path: nonEmpty,
  /** The problem in one or two sentences; the judge compares findings with it. */
  problem: nonEmpty,
  /** Why it was missed, to group the results: "rules", "outside-diff", ... */
  cause: nonEmpty,
});

/**
 * One commit of a pull request to review again. No `expected` marks a case where no reviewer
 * reported anything: a finding there is a possible false positive, to be read by a person.
 */
const caseSchema = v.strictObject({
  id: nonEmpty,
  repo: v.pipe(v.string(), v.regex(/^[^/\s]+\/[^/\s]+$/, "must be owner/name")),
  pr: v.pipe(v.number(), v.integer(), v.minValue(1)),
  title: v.string(),
  base: sha,
  head: sha,
  /** The description the reviewer gets. It must not hint at an expected problem or its fix. */
  body: v.optional(v.string(), ""),
  /** For a later push: the head this reviewer reviewed before (for `context.rereview`). */
  previous: v.optional(sha),
  expected: v.array(expectedSchema),
});
export type EvalCase = v.InferInput<typeof caseSchema>;
export type ExpectedProblem = v.InferOutput<typeof expectedSchema>;

/** Reads a JSON Lines case file. Errors name the line. */
export function parseCases(text: string): EvalCase[] {
  const out: EvalCase[] = [];
  const ids = new Set<string>();
  for (const [i, line] of text.split("\n").entries()) {
    if (!line.trim()) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch (e) {
      throw new Error(`line ${i + 1}: not valid JSON: ${(e as Error).message}`, { cause: e });
    }
    const r = v.safeParse(caseSchema, raw);
    if (!r.success) throw new Error(`line ${i + 1}: ${v.summarize(r.issues)}`);
    for (const id of [r.output.id, ...r.output.expected.map((e) => e.id)]) {
      if (ids.has(id)) throw new Error(`line ${i + 1}: duplicate id ${id}`);
      ids.add(id);
    }
    out.push(r.output);
  }
  return out;
}
