import type { LlmClient } from "../llm/client.js";
import { createLlmClient } from "../llm/index.js";
import type { Policy } from "../policy/schema.js";
import { CodeRabbitReviewer } from "./coderabbit.js";
import { SelfReviewer } from "./self.js";
import type { ReviewerAdapter } from "./types.js";

export type LlmFactoryFn = (config: Parameters<typeof createLlmClient>[0]) => LlmClient;

/**
 * Build the adapters named in the policy. Reviewers whose credentials are missing are
 * left out; steps for them are then marked unavailable, which triggers fallbacks.
 */
export function buildAdapters(
  policy: Policy,
  env: Record<string, string | undefined>,
  llmFactory: LlmFactoryFn = (c) => createLlmClient(c, env),
  log: (m: string) => void = () => {},
  /** Contents of each reviewer's `prompt.instructions_path` file, by reviewer name. */
  instructionFiles: Record<string, string> = {},
): Map<string, ReviewerAdapter> {
  const out = new Map<string, ReviewerAdapter>();
  for (const [name, cfg] of Object.entries(policy.reviewers)) {
    switch (cfg.adapter) {
      case "coderabbit":
        out.set(name, new CodeRabbitReviewer(name, cfg));
        break;
      case "human":
        break;
      case "anthropic":
      case "openai-compatible":
      case "bedrock":
      case "claude-code":
        try {
          out.set(
            name,
            new SelfReviewer(
              name,
              llmFactory(cfg),
              cfg.max_patch_chars,
              policy.model_input.exclude,
              {
                instructions: [cfg.prompt?.instructions, instructionFiles[name]].filter(
                  (t): t is string => Boolean(t),
                ),
                fullFiles: cfg.context?.full_files ?? false,
                ...(cfg.context?.inline_patch_chars
                  ? { inlinePatchChars: cfg.context.inline_patch_chars }
                  : {}),
                changedFilesOnly: cfg.context?.rereview === "changed_files",
                intent: cfg.context?.intent ?? false,
                twoStage: cfg.passes === "two_stage",
                ...(cfg.context?.guidelines ? { guidelines: cfg.context.guidelines } : {}),
                tools: {
                  repository: cfg.tools?.repository ?? true,
                  maxCalls: cfg.tools?.max_calls ?? 20,
                },
              },
            ),
          );
        } catch (e) {
          log(`reviewer ${name} disabled: ${(e as Error).message}`);
        }
        break;
    }
  }
  return out;
}

export type { ReviewerAdapter, RunContext } from "./types.js";
