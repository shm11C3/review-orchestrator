import type { Level } from "./levels.js";

export type FileStatus =
  | "added"
  | "modified"
  | "removed"
  | "renamed"
  | "copied"
  | "changed"
  | "unchanged";

export interface ChangedFile {
  path: string;
  previousPath?: string;
  status: FileStatus;
  additions: number;
  deletions: number;
  changes: number;
  /** Unified diff hunk text. Missing for binary files or very large diffs. */
  patch?: string;
  /** Git blob of the file at the head commit; a symlink's blob is its target path. */
  blobSha?: string;
}

export type AuthorAssociation =
  | "OWNER"
  | "MEMBER"
  | "COLLABORATOR"
  | "CONTRIBUTOR"
  | "FIRST_TIME_CONTRIBUTOR"
  | "FIRST_TIMER"
  | "MANNEQUIN"
  | "NONE";

export interface CommitInfo {
  sha: string;
  /** GitHub login the commit's author email maps to, or null when it maps to none. */
  authorLogin: string | null;
  /** GitHub verified the commit's signature. */
  verified: boolean;
  /** Commit message. Written by the author: untrusted text. */
  message?: string;
}

export interface PullRequestContext {
  repo: { owner: string; name: string };
  number: number;
  /** Untrusted: written by the PR author. */
  title: string;
  /** Untrusted: written by the PR author. */
  body: string;
  author: { login: string; association: AuthorAssociation; isBot: boolean };
  headSha: string;
  baseSha: string;
  baseRef: string;
  isFork: boolean;
  draft: boolean;
  labels: string[];
  files: ChangedFile[];
  /** True when GitHub did not return every changed file. */
  filesTruncated: boolean;
}

export type Stage = "off" | "shadow" | "sampled" | "trusted";
export const STAGES: readonly Stage[] = ["off", "shadow", "sampled", "trusted"];

export type Severity = "info" | "low" | "medium" | "high" | "critical";
export const SEVERITIES: readonly Severity[] = ["info", "low", "medium", "high", "critical"];

export function severityAtLeast(s: Severity, min: Severity): boolean {
  return SEVERITIES.indexOf(s) >= SEVERITIES.indexOf(min);
}

export interface Finding {
  path: string;
  line?: number;
  severity?: Severity;
  title: string;
  body: string;
  /** What is new since an earlier report of the same finding. Model output: untrusted text. */
  newEvidence?: string;
}

export interface RuleResult {
  level: Level;
  floor: Level;
  matched: string[];
  requireHuman: boolean;
  /** Files that matched no rule and fell back to the default level. */
  unmatchedFiles: number;
}

/** Tokens used by the model calls of one triage or one review, summed over its calls. */
export interface TokenUsage {
  /** Input tokens billed at the full price (not read from or written to the cache). */
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Number of API calls (turns of a tool loop count one each). */
  calls: number;
}

export interface TriageResult {
  ok: boolean;
  proposedLevel: Level;
  reasons: string[];
  confidence?: number;
  model?: string;
  inputHash?: string;
  error?: string;
  /** Files whose content was withheld from the model by `model_input.exclude`. */
  withheldFiles?: number;
  /** Tokens the triage call used, when the provider reported them (also on a failed call). */
  usage?: TokenUsage;
  /**
   * Triage judged that a maintainer must approve whatever the level. Only on ok results, and
   * only acted on when `triage.require_human` is on.
   */
  requiresMaintainer?: boolean;
  /** What the decision model in front of the LLM answered (`triage.decision_model`). */
  decisionModel?: DecisionModelRecord;
}

/**
 * The decision model's own answer, recorded whether or not it was used, so its thresholds
 * can be checked against the LLM's results.
 */
export interface DecisionModelRecord {
  model: string;
  stage: "shadow" | "trusted";
  /** `min_confidence` at the time of the decision. */
  minConfidence: number;
  /** True when this answer was the triage result and the LLM was not asked. */
  used: boolean;
  /** Most probable level; absent when the call failed. */
  level?: Level;
  probability?: number;
  probabilities?: Partial<Record<Level, number>>;
  /** Probability that a maintainer is needed; only with `triage.require_human`. */
  maintainerProbability?: number;
  error?: string;
  /** Tokens of the decision model's call; `TriageResult.usage` holds only the LLM's. */
  usage?: TokenUsage;
}

export type DowngradeReason =
  | "not_a_downgrade"
  | "author_not_eligible"
  | "blocked_by_floor"
  | "no_matching_class"
  | "model_input_withheld"
  | "stage_off"
  | "shadow"
  | "applied";

export interface DowngradeOutcome {
  className: string | null;
  stage: Stage | null;
  /** Stage after automatic demotion was applied. */
  effectiveStage: Stage | null;
  reason: DowngradeReason;
  /** The level the downgrade would have produced (recorded in shadow too). */
  targetLevel: Level | null;
}

export interface Resolution {
  finalLevel: Level;
  /** False when a downgrade was computed but only recorded (shadow). */
  applied: boolean;
  audit: boolean;
  downgrade: DowngradeOutcome;
}

/** Why `model_use` keeps the models from a pull request (ADR 0031). */
export interface ModelsWithheld {
  /** `unknown`: the commits could not be checked. */
  reason: "author" | "commits" | "unknown";
}

/** Why a rule's `waive_human` did or did not lift the maintainer requirement. */
export type HumanWaiverReason =
  | "applied"
  | "shadow"
  | "stage_off"
  | "rule_without_waiver"
  | "author_not_listed"
  | "checker_failed"
  | "commits_not_verified";

export interface HumanWaiver {
  /** Matched rules with `require_human` that the waiver would lift. */
  rules: string[];
  /** The lowest stage among those rules' waivers. */
  stage: "off" | "shadow" | "trusted";
  /** True when the requirement was lifted (`trusted` and every condition held). */
  applied: boolean;
  reason: HumanWaiverReason;
}

export type ReviewVerdict = "approve" | "request_changes";

export type StepRole = "primary" | "cascade" | "fallback" | "audit" | "sample";
export type StepState =
  | "planned"
  | "triggered"
  | "completed"
  | "unavailable"
  | "failed"
  | "skipped";

/** What of the change a reviewer did not see. */
export interface UnreadDiff {
  /** Changed files whose diff was not read in full. */
  files: number;
  /** The first of them. Paths come from the pull request: untrusted text. */
  names: string[];
  /** GitHub did not list every changed file. */
  listTruncated?: boolean;
}

export interface ReviewStep {
  reviewer: string;
  role: StepRole;
  state: StepState;
  /**
   * The worker's job for this step (`via: queue`). While it is open nobody can say when the
   * review comes, so a maintainer may approve instead of waiting (ADR 0032).
   */
  jobId?: string;
  triggeredAt?: string;
  completedAt?: string;
  findingsCount?: number;
  maxSeverity?: Severity;
  /** True when the reviewer cannot report severity. */
  severityUnknown?: boolean;
  /** True when the reviewer's GitHub review requested changes (state CHANGES_REQUESTED). */
  changesRequested?: boolean;
  /**
   * Set when the result is a review of an earlier head commit (that commit's sha), carried
   * to this one instead of requesting another review (CodeRabbit).
   */
  reviewedHead?: string;
  /**
   * Asked on every head (ADR 0035): a review of an earlier commit never completes this step.
   * `changesRequested` may then be set on a step that did not complete.
   */
  everyHead?: boolean;
  /** Completed by a maintainer's `@coderabbitai approve` alone: CodeRabbit never reviewed. */
  approvalOnly?: boolean;
  /**
   * The LLM reviewer's own judgment of the change (ADR 0016). Absent for reviewers that give
   * none (CodeRabbit) and for a step that did not complete.
   */
  verdict?: ReviewVerdict;
  /** Short reason the reviewer gave for its verdict. Model output: untrusted text. */
  verdictReason?: string;
  /**
   * A cascade or fallback step whose reviewer also has a sample step: it follows that step
   * instead of starting the reviewer a second time. It is not an independent review.
   */
  viaSample?: boolean;
  /**
   * The LLM reviewer was not shown the whole diff (ADR 0026). The verdict then covers only
   * what it read, and a maintainer must approve.
   */
  unread?: UnreadDiff;
  /** Ended unavailable because no review came in time; a late one still counts. */
  timedOut?: boolean;
  /** Observed only: the service runs on its own (shadow mode) and was not triggered. */
  passive?: boolean;
  /** Tokens the LLM reviewer's calls used, when the provider reported them. */
  usage?: TokenUsage;
  note?: string;
}

export type GateConclusion = "success" | "pending" | "action_required" | "neutral";

export interface HumanApproval {
  by: string;
  method: "review" | "button" | "comment";
  at: string;
  headSha: string;
}

export interface GateState {
  conclusion: GateConclusion;
  /** What the gate would be in enforce mode (equal to conclusion in enforce). */
  enforcedConclusion: Exclude<GateConclusion, "neutral">;
  reasons: string[];
  /**
   * One line saying why the gate is where it is (who it waits for, what a maintainer must
   * clear), for the check run title and the commit status. Built from policy names,
   * reviewer names and logins only. Absent in decisions written before it existed.
   */
  headline?: string;
  humanRequired: boolean;
  humanApproved: boolean;
  /** Approvals that satisfied the human requirement for this head commit. */
  approvals?: HumanApproval[];
  /**
   * `approval.human` includes `merge`: the maintainer requirement (`require_human`, a
   * `block_on` hold) is satisfied by the human who merges, so the gate does not wait for an
   * approval. Absent otherwise.
   */
  humanAtMerge?: boolean;
  /**
   * The enforced gate is `action_required` only because a maintainer has not approved this
   * head yet: an approval would pass it. The check run then stays `in_progress` and the
   * commit status `pending`, since the gate is waiting rather than failed. Absent when
   * anything else holds the gate (a request for changes, an unavailable reviewer, a hold
   * that waits for the merge) and in decisions written before this field existed.
   */
  awaitingMaintainer?: boolean;
}

/** Appended to the decision when the pull request is merged (ADR 0016). */
export interface MergeRecord {
  by: string;
  at: string;
  /** The check run's conclusion when it was merged. */
  gateConclusion: GateConclusion;
  /** Each reviewer's verdict at that time; reviewers without a verdict are left out. */
  verdicts: Record<string, ReviewVerdict>;
}

/** Size of the change under `require_human_above`. */
export interface ChangeSize {
  lines: number;
  files: number;
  /** What is above the limit, for people; absent when nothing is. */
  above?: string;
}

export interface Decision {
  schema: 1;
  repo: string;
  pr: number;
  headSha: string;
  baseSha: string;
  policyHash: string;
  /**
   * Content key of the pull request's change (see `patchKey`); absent when it cannot be
   * keyed. A new head with the same key and policy reuses this decision's completed reviews.
   */
  patchKey?: string;
  /** Head commit whose completed reviews this decision carries over (same patch, rebased). */
  carriedFrom?: string;
  /** "builtin" when the repository had no policy file. */
  policySource?: "file" | "builtin";
  /**
   * Set when the default branch's current policy differs from the one this decision used
   * (read from the PR's base commit). Recomputed on every run; display only.
   */
  policyDrift?: { branch: string; sha: string; hash: string };
  mode: "shadow" | "enforce";
  author: { login: string; association: AuthorAssociation };
  rule: RuleResult;
  triage: TriageResult;
  checkers: Record<string, boolean>;
  /**
   * Set when a matched rule with `require_human` has `waive_human`. When `applied`, `rule`
   * already has `requireHuman: false`; otherwise it is the record of what was checked.
   */
  humanWaiver?: HumanWaiver;
  /** Set when the policy has `require_human_above`. */
  size?: ChangeSize;
  /** Set when `model_use` keeps the models from this pull request. */
  modelsWithheld?: ModelsWithheld;
  resolution: Resolution;
  strategyLevel: Level;
  /** Meaning of the final level as the policy described it (`triage.prompt.levels`, else the built-in guide); display only. */
  levelMeaning?: string;
  steps: ReviewStep[];
  /** Set when this pull request was picked for a sampled second review (`sample`). */
  sampled?: { reviewers: string[]; rate: number };
  gate: GateState;
  missCandidate: boolean;
  /** Set by the `closed` (merged) event; never by a review run. */
  merge?: MergeRecord;
  decidedAt: string;
  updatedAt: string;
}
