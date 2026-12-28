import type { Level } from "./levels.js";
import type { ReplyOutcome } from "./reply.js";

/**
 * Reviewer precision from human labels (issue #36). The convention: a thumbs-up on a
 * reviewer's inline finding means it was useful, a thumbs-down means it was wrong or noise.
 */

/** GitHub reaction contents that label a finding. */
export const USEFUL_REACTION = "+1";
export const WRONG_REACTION = "-1";

/** What `replay` records about one inline finding of a reviewer. */
export interface FindingFeedback {
  /** Reviewer id, as in the decision's steps. */
  reviewer: string;
  commentId: number;
  path: string;
  line: number | null;
  /** Thumbs-up from the PR author or a collaborator, bots excluded. */
  useful: number;
  /** Thumbs-down, counted the same way. */
  wrong: number;
  /** The thread was resolved. */
  resolved: boolean;
  /** The commented line changed in a later commit. */
  outdated: boolean;
  /**
   * Review level the review was posted at, from the decision recorded on that review's head
   * commit (audit steps: the rule level). Absent when that decision cannot be read.
   */
  level?: Level;
  /** What the replies say became of the finding. Absent in records written before it was read. */
  reply?: ReplyOutcome;
}

export type FindingLabel = "useful" | "wrong" | "unlabelled";

/** More thumbs-up than thumbs-down is useful, the reverse is wrong; no votes or a tie is unlabelled. */
export function labelOf(f: Pick<FindingFeedback, "useful" | "wrong">): FindingLabel {
  if (f.useful > f.wrong) return "useful";
  if (f.wrong > f.useful) return "wrong";
  return "unlabelled";
}

/** A finding counts as acted on when its thread was resolved or its line changed later. */
export const actedOn = (f: Pick<FindingFeedback, "resolved" | "outdated">): boolean =>
  f.resolved || f.outdated;

/** A bot never labels a finding, whatever its permission on the repository. */
export function isBot(login: string, type: string): boolean {
  return type === "Bot" || login.endsWith("[bot]");
}

/** Precision as a whole percent, or null when no finding was labelled. */
export function precision(useful: number, wrong: number): number | null {
  return useful + wrong === 0 ? null : Math.round((100 * useful) / (useful + wrong));
}
