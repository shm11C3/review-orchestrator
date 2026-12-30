import type { PullRequestContext, ReviewStep } from "../core/types.js";
import type { GitHubPort, RepoRef } from "../github/port.js";
import type { Policy } from "../policy/schema.js";
import type { ButtonClick } from "./human.js";

export type TriggerKind = "inline" | "comment" | "label" | "api";

export interface ReviewerCapabilities {
  trigger: TriggerKind;
  resultSource: "inline" | "github_reviews" | "api";
  /** Whether findings carry a severity. */
  reportsSeverity: boolean;
  costHint?: "free" | "metered" | "quota";
}

export interface RunContext {
  gh: GitHubPort;
  repo: RepoRef;
  ctx: PullRequestContext;
  policy: Policy;
  env: Record<string, string | undefined>;
  /** No writes to GitHub and no paid reviewer calls. */
  dryRun: boolean;
  now: () => Date;
  /**
   * Wait until the head commit has been quiet for `seconds` (spec §18.4). "ready": go on;
   * "superseded": a newer commit arrived; "wait": not yet, a re-evaluation is scheduled.
   */
  debounce: (seconds: number) => Promise<"ready" | "superseded" | "wait">;
  /**
   * Wait for a reviewer that was asked, at most until `deadline`, then look again
   * ("ready"). The other answers are those of `debounce`. Absent on a run that must not
   * wait or start the next reviewer (a dry run, a run without credentials).
   */
  awaitReviewer?: (deadline: Date) => Promise<"ready" | "superseded" | "wait">;
  log: (message: string) => void;
  /** Path and hash of the policy, for a reviewer that works from a copy of its own. */
  policyPath?: string;
  policyHash?: string;
  /** Approve-button clicks received by the GitHub App since the last run. */
  clicks?: ButtonClick[];
  /** Login the orchestrator posts as, when known; used to recognise its own earlier output. */
  botLogin?: string;
  /** True when running as the GitHub App, so the Approve button works. */
  buttonsAvailable?: boolean;
}

export type StepUpdate = Partial<Omit<ReviewStep, "reviewer" | "role">>;

/**
 * A reviewer is anything that can be started and then observed (spec §7.2). Results are
 * read back as GitHub reviews where possible, so services without an API still fit.
 */
export interface ReviewerAdapter {
  readonly id: string;
  readonly capabilities: ReviewerCapabilities;
  /** `why`: one sentence saying why the plan starts this step, for a comment it posts. */
  trigger(run: RunContext, step: ReviewStep, why?: string): Promise<StepUpdate>;
  observe(run: RunContext, step: ReviewStep): Promise<StepUpdate>;
  /**
   * Re-reads a completed step whose result can still change on the same head (for
   * example CodeRabbit requesting changes after an earlier comment-only review).
   */
  refresh?(run: RunContext, step: ReviewStep): Promise<StepUpdate>;
  /** Until when the run should wait for a triggered step, or null when waiting is no use. */
  waitUntil?(run: RunContext, step: ReviewStep): Promise<Date | null>;
}
