import { createHash } from "node:crypto";
import { LEVELS, type Level } from "../core/levels.js";
import type {
  DecisionModelRecord,
  PullRequestContext,
  RuleResult,
  TriageResult,
} from "../core/types.js";
import { UsageCollector } from "../core/usage.js";
import type { DecisionClient, DecisionQuestion } from "../llm/decision.js";
import type { DecisionModelConfig } from "../policy/schema.js";
import {
  buildTriagePrompt,
  buildTriageRules,
  DEFAULT_LEVEL_GUIDE,
  type TriageGuidance,
} from "./index.js";

const MAINTAINER_QUESTION = `Does this change need a maintainer's judgment whatever its level, for example because it
touches security boundaries, credentials, unsafe code or FFI, data the app sends out, or
irreversible data changes?`;

interface FirstPass {
  record: DecisionModelRecord;
  /** The triage result to use when the answer is sure enough; null when it is not. */
  result: TriageResult | null;
}

const percent = (p: number): string => `${Math.floor(p * 100)}%`;

/** Ask the decision model. Never throws: a failure is recorded and gives no result. */
export async function askDecisionModel(
  connect: () => DecisionClient,
  config: DecisionModelConfig,
  ctx: PullRequestContext,
  rule: RuleResult,
  maxPatchChars: number,
  guidance: TriageGuidance,
  exclude: readonly string[],
): Promise<FirstPass> {
  const record: DecisionModelRecord = {
    model: config.model,
    stage: config.stage,
    minConfidence: config.min_confidence,
    used: false,
  };
  const usage = new UsageCollector();
  try {
    const client = connect();
    const rules = buildTriageRules(guidance);
    const { user, withheld } = buildTriagePrompt(ctx, rule, maxPatchChars, exclude);
    const questions: Record<string, DecisionQuestion> = {
      level: {
        type: "choice",
        instructions: `${rules}\n\nWhich review level does this pull request need?`,
        options: Object.fromEntries(
          LEVELS.map((l) => [l, `${l}: ${guidance.levels?.[l] ?? DEFAULT_LEVEL_GUIDE[l]}`]),
        ),
      },
    };
    if (guidance.requireHuman) {
      questions.maintainer = {
        type: "yes_no",
        instructions: `${rules}\n\n${MAINTAINER_QUESTION}`,
      };
    }
    const answers = await client.answer({ input: user, questions, onUsage: usage.onUsage });

    const probabilities: Partial<Record<Level, number>> = {};
    let level: Level | null = null;
    let sure = 0;
    if (answers.level?.type === "choice") {
      // From high to low with a strict comparison, so a tie goes to the higher level.
      for (const l of LEVELS.toReversed()) {
        const p = answers.level.probabilities[l];
        if (p === undefined) continue;
        probabilities[l] = p;
        if (p > sure) {
          sure = p;
          level = l;
        }
      }
    }
    if (level === null) throw new Error("no level in the answer");
    record.level = level;
    record.probability = sure;
    record.probabilities = probabilities;

    let maintainerSure = 1;
    if (answers.maintainer?.type === "yes_no") {
      const p = answers.maintainer.probability;
      record.maintainerProbability = p;
      maintainerSure = Math.max(p, 1 - p);
    }
    const confidence = Math.min(sure, maintainerSure);
    if (confidence < config.min_confidence) return { record, result: null };
    return {
      record,
      result: {
        ok: true,
        proposedLevel: level,
        reasons: [
          `${config.model} chose ${level} with a probability of ${percent(sure)}. A decision model gives no written reasons.`,
        ],
        confidence,
        ...((record.maintainerProbability ?? 0) > 0.5 ? { requiresMaintainer: true } : {}),
        model: config.model,
        inputHash: `sha256:${createHash("sha256").update(JSON.stringify(questions)).update(user).digest("hex")}`,
        ...(withheld > 0 ? { withheldFiles: withheld } : {}),
      },
    };
  } catch (e) {
    record.error = (e as Error).message.slice(0, 300);
    return { record, result: null };
  } finally {
    const total = usage.total();
    if (total) record.usage = total;
  }
}

/**
 * Triage with a decision model in front of the LLM (`triage.decision_model`).
 *
 * - `shadow`: both answer, the LLM's result is used, and the decision model's answer is
 *   recorded beside it, so a threshold can be chosen from the repository's own data.
 * - `trusted`: the LLM is asked only when the decision model failed or was not sure enough.
 */
export async function triageWithDecisionModel(
  stage: DecisionModelConfig["stage"],
  ask: () => Promise<FirstPass>,
  llm: () => Promise<TriageResult>,
): Promise<TriageResult> {
  if (stage === "shadow") {
    const [first, result] = await Promise.all([ask(), llm()]);
    return { ...result, decisionModel: first.record };
  }
  const { record, result } = await ask();
  if (result) return { ...result, decisionModel: { ...record, used: true } };
  return { ...(await llm()), decisionModel: record };
}
