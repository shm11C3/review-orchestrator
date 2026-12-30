import * as v from "valibot";
import { LEVELS } from "../core/levels.js";

const level = v.picklist(LEVELS);
const severity = v.picklist(["info", "low", "medium", "high", "critical"]);
const stage = v.picklist(["off", "shadow", "sampled", "trusted"]);
const nonEmpty = v.pipe(v.string(), v.minLength(1));
const positiveInt = v.pipe(v.number(), v.integer(), v.minValue(1));

export const CHECKER_IDS = [
  "docs_only",
  "lockfile_only",
  "rename_only",
  "whitespace_only",
  "test_only",
  "small_diff",
  "action_ref_only",
] as const;
export type CheckerId = (typeof CHECKER_IDS)[number];

/**
 * Lift this rule's `require_human` for pull requests opened by one of the listed bots, when
 * every listed checker passes and every commit is the bot's own, signed and verified by
 * GitHub. It removes only this rule's requirement: another rule, the strategy or triage can
 * still ask for a maintainer. `shadow` records what it would have done without applying it.
 */
const waiveHumanSchema = v.strictObject({
  authors: v.pipe(
    v.array(v.pipe(nonEmpty, v.endsWith("[bot]", "waive_human.authors: only bot logins"))),
    v.minLength(1),
  ),
  requires: v.pipe(v.array(v.picklist(CHECKER_IDS)), v.minLength(1)),
  stage: v.optional(v.picklist(["off", "shadow", "trusted"]), "shadow"),
});
export type WaiveHuman = v.InferOutput<typeof waiveHumanSchema>;

const ruleSchema = v.strictObject({
  name: nonEmpty,
  paths: v.pipe(v.array(nonEmpty), v.minLength(1)),
  level,
  floor: v.optional(level),
  require_human: v.optional(v.boolean(), false),
  waive_human: v.optional(waiveHumanSchema),
});

/**
 * With `block_on`, a completed review that reports a finding at or above `min_severity`
 * keeps the gate at action_required until a maintainer approves the head commit. With
 * `change_requests` (default true), a completed review whose GitHub state is
 * CHANGES_REQUESTED does the same; this is the only signal reviewers without severity
 * (CodeRabbit) give.
 */
const blockOn = v.optional(
  v.strictObject({
    min_severity: v.optional(severity, "high"),
    change_requests: v.optional(v.boolean(), true),
  }),
);

/**
 * A sampled second review: on a deterministic share of pull requests at the level (the same
 * PR always gets the same answer), these reviewers also review, so two reviewers can be
 * compared. The gate waits for them; one that is unavailable never blocks.
 */
const sampleSchema = v.optional(
  v.strictObject({
    reviewers: v.pipe(v.array(nonEmpty), v.minLength(1)),
    rate: v.pipe(v.number(), v.minValue(0), v.maxValue(1)),
  }),
);

const strategySchema = v.variant("type", [
  v.strictObject({
    type: v.literal("skip"),
    require_human: v.optional(v.boolean(), false),
  }),
  v.strictObject({
    type: v.literal("review"),
    reviewers: v.pipe(v.array(v.string()), v.minLength(1)),
    fallback: v.optional(v.string()),
    sample: sampleSchema,
    block_on: blockOn,
    require_human: v.optional(v.boolean(), false),
  }),
  v.strictObject({
    type: v.literal("cascade"),
    reviewers: v.pipe(v.array(v.string()), v.minLength(2)),
    escalate_on: v.optional(v.strictObject({ min_severity: v.optional(severity, "high") }), () => ({
      min_severity: "high" as const,
    })),
    fallback: v.optional(v.string()),
    sample: sampleSchema,
    block_on: blockOn,
    require_human: v.optional(v.boolean(), false),
  }),
  /**
   * Two reviewers, one at a time (ADR 0024). The first reviews the pull request once; the
   * second reviews later commits, and stands in when the first is unavailable or gives no
   * review within `wait_minutes`. Either one's review of the head satisfies the gate.
   * With one reviewer and a `fallback`, the first is asked on every push instead, and the
   * fallback only stands in (ADR 0035).
   */
  v.strictObject({
    type: v.literal("handoff"),
    reviewers: v.pipe(
      v.array(v.string()),
      v.minLength(1),
      v.maxLength(2, "handoff takes at most two reviewers: the first one, then who takes over"),
      v.check((r) => r[0] !== r[1], "handoff needs two different reviewers"),
    ),
    fallback: v.optional(v.string()),
    wait_minutes: v.optional(v.pipe(positiveInt, v.maxValue(60)), 15),
    block_on: blockOn,
    require_human: v.optional(v.boolean(), false),
  }),
]);
export type StrategyConfig = v.InferOutput<typeof strategySchema>;

const openAiCompatibleConfig = v.strictObject({
  adapter: v.literal("openai-compatible"),
  base_url: v.pipe(v.string(), v.url()),
  model: nonEmpty,
  /** Without it no key is sent, as for a server on one's own machine. */
  api_key_secret: v.optional(nonEmpty),
  /** Sent as it is; which values exist depends on the model. */
  reasoning_effort: v.optional(nonEmpty),
  /**
   * The server and the model can call tools, so a reviewer may read the repository
   * (ADR 0034). Off by default: a model that cannot would fail or ignore them.
   */
  tool_calls: v.optional(v.boolean(), false),
  /** The context the server runs the model with. A review stops reading before it is full. */
  context_tokens: v.optional(positiveInt),
  /** Most tokens of one answer, reasoning included. */
  max_output_tokens: v.optional(positiveInt),
  /** Longest wait for one answer. Default: 120. */
  timeout_seconds: v.optional(v.pipe(positiveInt, v.maxValue(3600))),
  max_patch_chars: v.optional(positiveInt, 60_000),
});

const anthropicConfig = v.strictObject({
  adapter: v.literal("anthropic"),
  model: nonEmpty,
  api_key_secret: v.optional(nonEmpty, "ANTHROPIC_API_KEY"),
  effort: v.optional(v.picklist(["low", "medium", "high", "xhigh", "max"])),
  max_patch_chars: v.optional(positiveInt, 200_000),
});

/** Claude on Amazon Bedrock. Credentials come from the environment (e.g. GitHub OIDC). */
const bedrockConfig = v.strictObject({
  adapter: v.literal("bedrock"),
  /** Bedrock model id, e.g. "anthropic.claude-opus-5-5". */
  model: nonEmpty,
  /** AWS region; defaults to AWS_REGION / AWS_DEFAULT_REGION. */
  region: v.optional(nonEmpty),
  effort: v.optional(v.picklist(["low", "medium", "high", "xhigh", "max"])),
  max_patch_chars: v.optional(positiveInt, 200_000),
});

/**
 * Claude through the Claude Code program (`claude -p`) on the machine that runs the review,
 * signed in with its user's own Claude plan. For a review run on one's own machine; a
 * GitHub-hosted runner has no such login.
 */
const claudeCodeConfig = v.strictObject({
  adapter: v.literal("claude-code"),
  model: nonEmpty,
  effort: v.optional(v.picklist(["low", "medium", "high", "xhigh", "max"])),
  max_patch_chars: v.optional(positiveInt, 200_000),
});

const llmConfig = v.variant("adapter", [
  openAiCompatibleConfig,
  anthropicConfig,
  bedrockConfig,
  claudeCodeConfig,
]);
export type LlmConfig = v.InferOutput<typeof llmConfig>;

/**
 * Repository-specific guidance for triage. It shapes the model's judgment only: the
 * safety rules (raising always wins, lowering needs evidence or a stage) do not change.
 */
const guidanceEntries = {
  /** Extra guidance, inline. */
  instructions: v.optional(nonEmpty),
  /** Extra guidance from a file, read from the base branch like the policy. */
  instructions_path: v.optional(
    v.pipe(nonEmpty, v.regex(/^[^/]/, "must be relative to the repository root")),
  ),
};

const triagePromptSchema = v.strictObject({
  /** Replaces the default description of individual levels. */
  levels: v.optional(
    v.strictObject({
      L0: v.optional(nonEmpty),
      L1: v.optional(nonEmpty),
      L2: v.optional(nonEmpty),
      L3: v.optional(nonEmpty),
      L4: v.optional(nonEmpty),
    }),
  ),
  ...guidanceEntries,
});
export type TriagePrompt = v.InferOutput<typeof triagePromptSchema>;

/**
 * Repository guidance for an LLM reviewer (adapter anthropic / openai-compatible /
 * bedrock used as a reviewer). Same shape and rules as `triage.prompt` without `levels`.
 */
const reviewerPromptSchema = v.strictObject(guidanceEntries);
export type ReviewerPrompt = v.InferOutput<typeof reviewerPromptSchema>;

/**
 * The repository's own rules, given to the reviewer for the files a pull request changes.
 * Read from the base commit, so a pull request cannot rewrite the rules it is reviewed by.
 */
const guidelinesSchema = v.strictObject({
  /** `AGENTS.md` in the directory of each changed file and in every directory above it. */
  agents_md: v.optional(v.boolean(), true),
  /** Other rule files, each used when a changed file matches `paths`. */
  files: v.optional(
    v.array(
      v.strictObject({
        path: v.pipe(nonEmpty, v.regex(/^[^/]/, "must be relative to the repository root")),
        paths: v.pipe(v.array(nonEmpty), v.minLength(1)),
      }),
    ),
    () => [],
  ),
});
export type ReviewerGuidelines = v.InferOutput<typeof guidelinesSchema>;

/** What a reviewer may see besides the diff. Off by default: it costs tokens. */
const reviewerContextSchema = v.strictObject({
  /** Include the post-change content of changed files, within `max_patch_chars`. */
  full_files: v.optional(v.boolean(), false),
  /**
   * Most characters of diff, and of `full_files` content, in the message itself; the reviewer
   * reads the rest of the diff with a tool (ADR 0025). Default: `max_patch_chars`. Without repository tools it has no effect.
   */
  inline_patch_chars: v.optional(positiveInt),
  /**
   * Also send the commit messages and the issues the description links, and have the reviewer
   * check what they say against the code (ADR 0027).
   */
  intent: v.optional(v.boolean(), false),
  /**
   * `changed_files`: a later review gets the diff of the files that changed since this
   * reviewer's last review, and reads the others with a tool when it needs them (ADR 0028).
   */
  rereview: v.optional(v.picklist(["full", "changed_files"]), "full"),
  guidelines: v.optional(guidelinesSchema),
});
export type ReviewerContext = v.InferOutput<typeof reviewerContextSchema>;

/**
 * Read-only repository tools during an LLM review (list_files, read_file, search at the
 * head commit). On by default; an openai-compatible reviewer uses them only with
 * `tool_calls: true`.
 */
const reviewerToolsSchema = v.strictObject({
  repository: v.optional(v.boolean(), true),
  /** Most tool calls in one review. */
  max_calls: v.optional(positiveInt, 20),
});
export type ReviewerTools = v.InferOutput<typeof reviewerToolsSchema>;

const reviewerExtras = {
  prompt: v.optional(reviewerPromptSchema),
  context: v.optional(reviewerContextSchema),
  tools: v.optional(reviewerToolsSchema),
  /**
   * `single`: one pass that finds and verifies. `two_stage`: a first pass lists suspected
   * problems broadly, a second verifies each one and reports only what holds (ADR 0020).
   */
  passes: v.optional(v.picklist(["single", "two_stage"]), "single"),
};

/**
 * A decision model asked before the triage LLM. It returns a probability per level instead
 * of text, so the LLM is needed only where it is not sure (ADR 0022).
 */
const decisionModelSchema = v.strictObject({
  adapter: v.literal("gemini-decisions"),
  model: nonEmpty,
  api_key_secret: v.optional(nonEmpty, "GEMINI_API_KEY"),
  /** Below this probability the LLM decides. Choose it from recorded shadow answers. */
  min_confidence: v.optional(v.pipe(v.number(), v.minValue(0.5), v.maxValue(1)), 0.9),
  /** `shadow`: ask both, use the LLM, record both. `trusted`: skip the LLM when sure. */
  stage: v.optional(v.picklist(["shadow", "trusted"]), "shadow"),
});
export type DecisionModelConfig = v.InferOutput<typeof decisionModelSchema>;

const triageExtras = {
  prompt: v.optional(triagePromptSchema),
  decision_model: v.optional(decisionModelSchema),
  /**
   * Let triage ask for a maintainer whatever the level (`requires_maintainer`). It can only
   * add a maintainer, never remove one a rule or strategy requires.
   */
  require_human: v.optional(v.boolean(), false),
};

/**
 * `queue`: a worker on a machine of your own makes the call, and the run that needs it only
 * asks and collects the answer (ADR 0032). Needs `queue`. Default: the run calls the model.
 */
const viaQueue = { via: v.optional(v.literal("queue")) };

const triageConfig = v.variant("adapter", [
  v.strictObject({ ...openAiCompatibleConfig.entries, ...viaQueue, ...triageExtras }),
  v.strictObject({ ...anthropicConfig.entries, ...viaQueue, ...triageExtras }),
  v.strictObject({ ...bedrockConfig.entries, ...viaQueue, ...triageExtras }),
  v.strictObject({ ...claudeCodeConfig.entries, ...viaQueue, ...triageExtras }),
]);
export type TriageConfig = v.InferOutput<typeof triageConfig>;

const reviewerSchema = v.variant("adapter", [
  v.strictObject({ ...openAiCompatibleConfig.entries, ...viaQueue, ...reviewerExtras }),
  v.strictObject({ ...anthropicConfig.entries, ...viaQueue, ...reviewerExtras }),
  v.strictObject({ ...bedrockConfig.entries, ...viaQueue, ...reviewerExtras }),
  v.strictObject({ ...claudeCodeConfig.entries, ...viaQueue, ...reviewerExtras }),
  v.strictObject({
    adapter: v.literal("coderabbit"),
    trigger: v.optional(v.picklist(["comment", "label"]), "comment"),
    label: v.optional(v.string(), "coderabbit-review"),
    bot_login: v.optional(v.string(), "coderabbitai[bot]"),
    budget: v.optional(
      v.strictObject({
        max_per_head: v.optional(positiveInt, 1),
        debounce_seconds: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0)), 180),
      }),
      () => ({ max_per_head: 1, debounce_seconds: 180 }),
    ),
  }),
  v.strictObject({
    adapter: v.literal("human"),
    maintainers: v.pipe(v.array(nonEmpty), v.minLength(1)),
  }),
]);
/** Reviewers that call a model of the user's own account (CodeRabbit is a service of its own). */
export const MODEL_ADAPTERS: ReadonlySet<string> = new Set([
  "anthropic",
  "openai-compatible",
  "bedrock",
  "claude-code",
]);
export type ReviewerConfig = v.InferOutput<typeof reviewerSchema>;

const downgradeClass = v.strictObject({
  name: v.pipe(v.string(), v.regex(/^[a-z0-9][a-z0-9-]*$/)),
  requires: v.array(v.picklist(CHECKER_IDS)),
  allowed_levels: v.pipe(v.array(level), v.minLength(1)),
  stage: v.optional(stage, "shadow"),
});
export type DowngradeClass = v.InferOutput<typeof downgradeClass>;

export const HUMAN_APPROVAL_METHODS = ["review", "button", "comment", "merge"] as const;
export type HumanApprovalMethod = (typeof HUMAN_APPROVAL_METHODS)[number];

/** Spec §17. */
const approvalSchema = v.strictObject({
  /** Approve the PR as the orchestrator once the gate passes (enforce mode only). */
  bot: v.optional(v.picklist(["off", "when_gate_passes"]), "off"),
  /**
   * Accepted ways for a maintainer to approve. `button` needs the GitHub App. `merge` means
   * the maintainer who merges is the approval: the gate never waits for one (ADR 0016).
   */
  human: v.optional(v.pipe(v.array(v.picklist(HUMAN_APPROVAL_METHODS)), v.minLength(1)), () => [
    "review" as const,
  ]),
  /**
   * Let the bot approve a pull request that needs a maintainer (`require_human`, or held for
   * one at merge). Off: the bot leaves those to the human. Never applies to policy,
   * triage-instruction and reviewer-instruction changes (see `bot_approves_policy_changes`).
   */
  bot_approves_require_human: v.optional(v.boolean(), false),
  /**
   * Let the bot approve a change to the policy or to the triage and reviewer instructions,
   * once the gate passes and a maintainer has approved the current head commit. Off (the
   * default): the bot never approves those, and a protected branch that requires an approving
   * review needs another maintainer's review or an admin bypass. `bot_approves_require_human`
   * never stands in for the maintainer here.
   */
  bot_approves_policy_changes: v.optional(v.boolean(), false),
  /**
   * Whether the pull request's author may approve it. `never`: their approval never counts.
   * `except_policy`: it counts, except on policy and instruction changes (comments never
   * count there). `always`: it counts everywhere, and the author's own comment counts even
   * on policy and instruction changes.
   */
  self: v.optional(v.picklist(["never", "except_policy", "always"]), "except_policy"),
});
export type ApprovalPolicy = v.InferOutput<typeof approvalSchema>;

const DEFAULT_PATHS = {
  docs_paths: ["**/*.md", "docs/**"],
  test_paths: ["**/tests/**", "**/*.test.*", "**/*.spec.*"],
  lockfiles: [
    "Cargo.lock",
    "package-lock.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "bun.lock",
    "bun.lockb",
  ],
};
const DEFAULT_ASSOCIATIONS = ["OWNER", "MEMBER", "COLLABORATOR"] as const;

const pathsSchema = v.strictObject({
  docs_paths: v.optional(v.array(v.string()), () => [...DEFAULT_PATHS.docs_paths]),
  test_paths: v.optional(v.array(v.string()), () => [...DEFAULT_PATHS.test_paths]),
  lockfiles: v.optional(v.array(v.string()), () => [...DEFAULT_PATHS.lockfiles]),
});

const downgradeSchema = v.strictObject({
  max_steps: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(4)), 1),
  small_diff_lines: v.optional(positiveInt, 20),
  authors: v.optional(
    v.strictObject({
      associations: v.optional(
        v.array(v.picklist(["OWNER", "MEMBER", "COLLABORATOR", "CONTRIBUTOR"])),
        () => [...DEFAULT_ASSOCIATIONS],
      ),
      bots: v.optional(v.array(v.string()), () => []),
      /** Logins coding agents open PRs under; never trusted by association alone. */
      agents: v.optional(v.array(v.string()), () => []),
    }),
    () => ({ associations: [...DEFAULT_ASSOCIATIONS], bots: [], agents: [] }),
  ),
  sampling: v.optional(
    v.strictObject({
      sampled_rate: v.optional(v.pipe(v.number(), v.minValue(0), v.maxValue(1)), 0.3),
      trusted_rate: v.optional(v.pipe(v.number(), v.minValue(0), v.maxValue(1)), 0.05),
    }),
    () => ({ sampled_rate: 0.3, trusted_rate: 0.05 }),
  ),
  miss_window_days: v.optional(positiveInt, 30),
  classes: v.optional(v.array(downgradeClass), () => []),
});

/**
 * Checks that span fields. Messages carry their path, since issues added here have none.
 */
type PolicyShape = v.InferOutput<typeof policyObject>;
function crossFieldIssues(p: PolicyShape): string[] {
  const issues: string[] = [];
  for (const l of LEVELS) {
    if (!p.strategies[l]) issues.push(`strategies.${l}: missing strategy ${l}`);
  }
  const known = new Set(Object.keys(p.reviewers));
  for (const [l, s] of Object.entries(p.strategies)) {
    if (!s || s.type === "skip") continue;
    for (const r of [...s.reviewers, ...("fallback" in s && s.fallback ? [s.fallback] : [])]) {
      if (!known.has(r)) issues.push(`strategies.${l}: unknown reviewer "${r}"`);
      else if (s.type === "handoff" && p.reviewers[r]?.adapter === "human") {
        issues.push(`strategies.${l}: reviewer "${r}" is a human reviewer`);
      }
    }
    if (s.type === "handoff") {
      if (s.reviewers.length === 1 && !s.fallback) {
        issues.push(
          `strategies.${l}: handoff needs who takes over: a second reviewer (for later pushes) or a fallback (the first reviewer is asked on every push)`,
        );
      } else if (s.reviewers.length === 2 && s.fallback) {
        issues.push(`strategies.${l}: handoff takes a second reviewer or a fallback, not both`);
      } else if (s.fallback === s.reviewers[0]) {
        issues.push(`strategies.${l}: handoff needs two different reviewers`);
      }
    }
    // Only CodeRabbit reviews a pull request once and carries that review to later commits
    // (ADR 0019); an LLM first reviewer would review every push and never hand over.
    const first = s.type === "handoff" ? p.reviewers[s.reviewers[0] ?? ""] : undefined;
    if (first && first.adapter !== "coderabbit" && first.adapter !== "human") {
      issues.push(`strategies.${l}: the first reviewer of a handoff must be a coderabbit reviewer`);
    }
  }
  for (const [l, s] of Object.entries(p.strategies)) {
    if (!s || !("sample" in s) || !s.sample) continue;
    for (const r of s.sample.reviewers) {
      const cfg = p.reviewers[r];
      if (!cfg) issues.push(`strategies.${l}.sample: unknown reviewer "${r}"`);
      else if (cfg.adapter === "human") {
        issues.push(`strategies.${l}.sample: reviewer "${r}" is a human reviewer`);
      }
    }
  }
  const hasHuman = Object.values(p.reviewers).some((r) => r.adapter === "human");
  const needsHuman =
    p.rules.some((r) => r.require_human) ||
    Object.values(p.strategies).some((s) => s?.require_human) ||
    p.triage?.require_human === true ||
    p.require_human_above !== undefined ||
    p.model_use !== undefined;
  // With `merge` the human is whoever merges, so no maintainer list is needed.
  if (needsHuman && !hasHuman && !p.approval.human.includes("merge")) {
    issues.push(
      "reviewers: require_human (or require_human_above, model_use) is used but no reviewer with adapter: human is configured",
    );
  }
  if (p.approval.bot_approves_policy_changes && p.approval.bot !== "when_gate_passes") {
    issues.push(
      "approval.bot_approves_policy_changes: has no effect unless approval.bot is when_gate_passes",
    );
  }
  for (const r of p.rules) {
    if (r.waive_human && !r.require_human) {
      issues.push(`rules.${r.name}: waive_human needs require_human: true`);
    }
  }
  const queued = [p.triage, ...Object.values(p.reviewers)].filter(
    (c) => c !== undefined && "via" in c && c.via === "queue",
  );
  if (queued.length > 0 && !p.queue) issues.push("queue: missing, but `via: queue` is used");
  // The worker is somebody's own machine: whose pull requests it works on is said, not assumed.
  if (queued.length > 0 && !p.model_use) {
    issues.push("model_use: required when a model is used `via: queue`");
  }
  const names = new Set<string>();
  for (const c of p.downgrade?.classes ?? []) {
    if (names.has(c.name)) issues.push(`downgrade.classes: duplicate class "${c.name}"`);
    names.add(c.name);
  }
  return issues;
}

/**
 * Files whose content is never sent to an LLM (triage or the `self` reviewer). The path
 * and change counts are still sent; only the patch is replaced by a placeholder.
 */
const modelInputSchema = v.strictObject({
  exclude: v.optional(v.array(nonEmpty), () => []),
});
export type ModelInput = v.InferOutput<typeof modelInputSchema>;

/**
 * A change larger than this needs a maintainer whatever its level, and whether or not the
 * reviewers could read all of it (ADR 0026). Off by default. It does not change the level or
 * the reviewers.
 */
const requireHumanAboveSchema = v.pipe(
  v.strictObject({
    /** Added plus deleted lines. */
    changed_lines: v.optional(positiveInt),
    changed_files: v.optional(positiveInt),
    /** Paths that do not count, besides `paths.lockfiles`: generated files, documents. */
    exclude: v.optional(v.array(nonEmpty), () => []),
  }),
  v.check(
    (x) => x.changed_lines !== undefined || x.changed_files !== undefined,
    "require_human_above: set changed_lines or changed_files",
  ),
);

/** Where jobs for the worker go: an SQS queue and the DynamoDB table with their state. */
const queueSchema = v.strictObject({
  adapter: v.literal("sqs"),
  region: nonEmpty,
  queue_url: nonEmpty,
  table: nonEmpty,
  /**
   * How long a run waits for a job while the worker is running. After that the run ends, and
   * a scheduled run collects the result. Keep it below the timeout of the workflow's job.
   */
  wait_minutes: v.optional(positiveInt, 20),
});
export type QueueConfig = v.InferOutput<typeof queueSchema>;

/**
 * Whose pull requests triage and the model reviewers work on (ADR 0031). Any other pull
 * request keeps the level of the path rules and always waits for a maintainer. Off by
 * default: the models are used for everyone.
 */
const modelUseSchema = v.strictObject({
  /** Logins of pull request authors, bots with their `[bot]` suffix. */
  authors: v.pipe(v.array(nonEmpty), v.minLength(1)),
  /** Further logins whose commits those pull requests may contain, such as a coding agent's. */
  commit_authors: v.optional(v.array(nonEmpty), () => []),
});

const policyObject = v.strictObject({
  version: v.literal(1),
  mode: v.optional(v.picklist(["shadow", "enforce"]), "shadow"),
  default_level: v.optional(level, "L2"),
  paths: v.optional(pathsSchema, () => ({
    docs_paths: [...DEFAULT_PATHS.docs_paths],
    test_paths: [...DEFAULT_PATHS.test_paths],
    lockfiles: [...DEFAULT_PATHS.lockfiles],
  })),
  rules: v.optional(v.array(ruleSchema), () => []),
  strategies: v.record(level, strategySchema),
  require_human_above: v.optional(requireHumanAboveSchema),
  model_use: v.optional(modelUseSchema),
  queue: v.optional(queueSchema),
  triage: v.optional(triageConfig),
  model_input: v.optional(modelInputSchema, () => ({ exclude: [] })),
  reviewers: v.optional(v.record(v.string(), reviewerSchema), () => ({})),
  downgrade: v.optional(downgradeSchema),
  approval: v.optional(approvalSchema, () => ({
    bot: "off" as const,
    human: ["review" as const],
    bot_approves_require_human: false,
    bot_approves_policy_changes: false,
    self: "except_policy" as const,
  })),
});

export const policySchema = v.pipe(
  policyObject,
  v.rawCheck(({ dataset, addIssue }) => {
    if (!dataset.typed) return;
    for (const message of crossFieldIssues(dataset.value)) addIssue({ message });
  }),
);

export type Policy = v.InferOutput<typeof policySchema>;
export type DowngradePolicy = NonNullable<Policy["downgrade"]>;
