import { createHash } from "node:crypto";
import * as v from "valibot";
import { parse } from "yaml";
import { type Policy, policySchema } from "./schema.js";

export interface LoadedPolicy {
  policy: Policy;
  /** sha256 of the raw policy text, before env substitution. */
  hash: string;
}

export class PolicyError extends Error {
  constructor(
    message: string,
    readonly issues: string[] = [],
  ) {
    super(issues.length ? `${message}\n- ${issues.join("\n- ")}` : message);
    this.name = "PolicyError";
  }
}

const ENV_PATTERN = /\$\{([A-Z0-9_]+)\}/g;

function substituteEnv(value: unknown, env: Record<string, string | undefined>): unknown {
  if (typeof value === "string") {
    return value.replace(ENV_PATTERN, (_, name: string) => env[name] ?? "");
  }
  if (Array.isArray(value)) return value.map((item) => substituteEnv(item, env));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, substituteEnv(item, env)] as const),
    );
  }
  return value;
}

/** Names of `${VAR}` references in the policy text. */
export function referencedEnv(text: string): string[] {
  return [...new Set([...text.matchAll(ENV_PATTERN)].map((m) => m[1] as string))];
}

export function hashPolicyText(text: string): string {
  return `sha256:${createHash("sha256").update(text).digest("hex")}`;
}

/**
 * The hash recorded for a policy: the policy text, plus the triage instructions file it
 * refers to (read from the same commit), so changing either recomputes decisions.
 */
export function policyHash(
  policyText: string,
  instructions: readonly { path: string; text: string }[] = [],
): string {
  return hashPolicyText(
    policyText + instructions.map((f) => `\u0000${f.path}\u0000${f.text}`).join(""),
  );
}

/**
 * Instruction files that belong to the policy, in hashing order: the triage file, then
 * each distinct reviewer file. `label` names the policy key, for errors.
 */
export function instructionFiles(policy: Policy): { path: string; label: string }[] {
  const out: { path: string; label: string }[] = [];
  const triage = policy.triage?.prompt?.instructions_path;
  if (triage) out.push({ path: triage, label: "triage.prompt.instructions_path" });
  for (const [name, cfg] of Object.entries(policy.reviewers)) {
    const path = "prompt" in cfg ? cfg.prompt?.instructions_path : undefined;
    if (path && !out.some((f) => f.path === path)) {
      out.push({ path, label: `reviewers.${name}.prompt.instructions_path` });
    }
  }
  return out;
}

/**
 * Parse and validate a policy file. `${VAR}` references are substituted from `env`
 * so that model names and endpoints can live in repository variables.
 */
export function loadPolicy(
  text: string,
  env: Record<string, string | undefined> = process.env,
): LoadedPolicy {
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (e) {
    throw new PolicyError(`policy is not valid YAML: ${(e as Error).message}`);
  }
  const result = v.safeParse(policySchema, substituteEnv(raw, env));
  if (!result.success) {
    throw new PolicyError(
      "policy failed validation",
      result.issues.map((i) => {
        const path = v.getDotPath(i);
        return path ? `${path}: ${i.message}` : i.message;
      }),
    );
  }
  return { policy: result.output, hash: hashPolicyText(text) };
}
