import { createHash } from "node:crypto";

/**
 * Deterministic number in [0, 1) derived from the inputs, so replaying a decision
 * makes the same audit choice.
 */
export function deterministicUnit(...parts: string[]): number {
  const hex = createHash("sha256").update(parts.join(":")).digest("hex").slice(0, 8);
  return Number.parseInt(hex, 16) / 0x1_0000_0000;
}
