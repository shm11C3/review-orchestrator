import type { TokenUsage } from "./types.js";

export const zeroUsage = (): TokenUsage => ({
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  calls: 0,
});

/** Sum of two usages (a new object). */
export function addUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    calls: a.calls + b.calls,
  };
}

/**
 * Collects the usage of every API call of one triage or one review. `onUsage` is passed to
 * the client as `JsonRequest.onUsage`; `total()` is undefined when no call reported usage,
 * so a provider that reports none leaves the field out of the decision.
 */
export class UsageCollector {
  private sum: TokenUsage | undefined;
  readonly onUsage = (u: TokenUsage): void => {
    this.sum = addUsage(this.sum ?? zeroUsage(), u);
  };
  total(): TokenUsage | undefined {
    return this.sum;
  }
}
