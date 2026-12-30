import { createHash } from "node:crypto";
import * as v from "valibot";
import { LEVELS } from "../core/levels.js";

/**
 * The jobs a worker takes from the queue and what it hands back (ADR 0032). A job only names
 * the work: the worker reads the pull request and its policy from GitHub by itself, and the
 * run that posts the result checks it against these schemas, as untrusted input.
 */

const text = (max: number) => v.pipe(v.string(), v.maxLength(max));
const sha = v.pipe(v.string(), v.regex(/^[0-9a-f]{40}$/));
const count = v.pipe(v.number(), v.integer(), v.minValue(0));

const target = {
  v: v.literal(1),
  id: v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/)),
  repo: v.object({ owner: text(100), repo: text(100) }),
  pr: v.pipe(count, v.minValue(1)),
  headSha: sha,
  policyPath: text(300),
  /** The worker must arrive at the same policy, or its result is for other rules. */
  policyHash: text(100),
};

export const jobSchema = v.variant("kind", [
  v.object({ kind: v.literal("triage"), ...target }),
  v.object({
    kind: v.literal("review"),
    ...target,
    reviewer: text(100),
    /** Login the orchestrator posts as, to recognise its earlier reviews. */
    botLogin: v.optional(text(100)),
  }),
]);
export type Job = v.InferOutput<typeof jobSchema>;
export type TriageJob = Extract<Job, { kind: "triage" }>;
export type ReviewJob = Extract<Job, { kind: "review" }>;
type WithoutId<T> = T extends unknown ? Omit<T, "v" | "id"> : never;

/** The same work always gets the same id, so asking twice makes one job. */
export function makeJob<T extends WithoutId<Job>>(work: T): T & { v: 1; id: string } {
  const key = [
    work.kind,
    `${work.repo.owner}/${work.repo.repo}`.toLowerCase(),
    work.pr,
    work.headSha,
    work.policyHash,
    "reviewer" in work ? work.reviewer : "",
  ];
  return { v: 1, id: createHash("sha256").update(JSON.stringify(key)).digest("hex"), ...work };
}

const usage = v.object({
  inputTokens: count,
  outputTokens: count,
  cacheReadTokens: count,
  cacheWriteTokens: count,
  calls: count,
});

export const triageResultSchema = v.object({
  proposedLevel: v.picklist(LEVELS),
  reasons: v.pipe(v.array(text(500)), v.maxLength(10)),
  confidence: v.optional(v.pipe(v.number(), v.minValue(0), v.maxValue(1))),
  requiresMaintainer: v.optional(v.boolean()),
  model: v.optional(text(100)),
  inputHash: v.optional(text(100)),
  withheldFiles: v.optional(count),
  usage: v.optional(usage),
});
export type TriageJobResult = v.InferOutput<typeof triageResultSchema>;

const finding = v.object({
  path: text(1000),
  line: v.optional(v.pipe(count, v.minValue(1))),
  severity: v.optional(v.picklist(["info", "low", "medium", "high", "critical"])),
  title: text(200),
  body: text(2000),
  newEvidence: v.optional(text(500)),
});

export const reviewResultSchema = v.object({
  summary: text(2000),
  findings: v.pipe(
    v.array(
      v.object({
        finding,
        /** Root comment of the open thread this finding continues. */
        continues: v.optional(count),
      }),
    ),
    v.maxLength(50),
  ),
  /** Null when the reviewer could not read what it needed (ADR 0021). */
  verdict: v.nullable(v.picklist(["approve", "request_changes"])),
  reason: text(1000),
  notes: v.pipe(v.array(text(500)), v.maxLength(30)),
  unread: v.optional(
    v.object({
      files: count,
      names: v.pipe(v.array(text(1000)), v.maxLength(100)),
      listTruncated: v.optional(v.boolean()),
    }),
  ),
  /** Paths of the files read in full; only with `context.rereview: changed_files`. */
  readFiles: v.optional(v.pipe(v.array(text(1000)), v.maxLength(3000))),
  usage: v.optional(usage),
});
export type ReviewJobResult = v.InferOutput<typeof reviewResultSchema>;
export type JobResult = TriageJobResult | ReviewJobResult;
