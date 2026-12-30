import type { LlmConfig } from "../policy/schema.js";
import { AnthropicClient } from "./anthropic.js";
import { BedrockClient } from "./bedrock.js";
import { ClaudeCodeClient } from "./claude-code.js";
import type { LlmClient } from "./client.js";
import { NotOwnWork, type OwnWork } from "./own-work.js";
import { OpenAiCompatibleClient } from "./openai-compatible.js";

export function createLlmClient(
  config: LlmConfig,
  env: Record<string, string | undefined> = process.env,
  /** Required for `claude-code`; the other adapters may work on anyone's pull request. */
  own?: OwnWork,
): LlmClient {
  switch (config.adapter) {
    case "anthropic":
      return new AnthropicClient(config, env);
    case "openai-compatible":
      return new OpenAiCompatibleClient(config, env);
    case "bedrock":
      return new BedrockClient(config, env);
    case "claude-code":
      if (!own) throw new NotOwnWork("nothing shows whose this one is");
      return new ClaudeCodeClient(own, config, env);
  }
}

export * from "./client.js";
