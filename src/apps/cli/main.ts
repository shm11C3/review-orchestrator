import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { parseArgs } from "node:util";
import { buildAdapters } from "../../adapters/index.js";
import { SelfReviewer } from "../../adapters/self.js";
import { extractDecision, renderSummary } from "../../core/decision.js";
import { buildReport, type DecisionRecord, renderReport } from "../../core/report.js";
import { collectFeedback } from "../../engine/feedback.js";
import { handlePullRequest } from "../../engine/handle.js";
import { CHECK_NAME } from "../../engine/publish.js";
import { parseCases } from "../../eval/cases.js";
import { CloneSource } from "../../eval/clone.js";
import { renderEvaluation } from "../../eval/report.js";
import { runEvaluation } from "../../eval/run.js";
import { OctokitPort } from "../../github/octokit.js";
import type { RepoRef } from "../../github/port.js";
import { createLlmClient } from "../../llm/index.js";
import { OwnWork } from "../../llm/own-work.js";
import { loadPolicy, referencedEnv } from "../../policy/load.js";
import type { LlmConfig } from "../../policy/schema.js";
import { AwsQueue } from "../../queue/aws.js";
import { work } from "../../queue/work.js";
import { runWorker } from "../../queue/worker.js";
import { applySetup, buildRuleSpec, renderPlan, type SetupInput } from "../../setup/claude-oidc.js";
import { provideAnthropicIdentityToken } from "../action/anthropic-oidc.js";
import {
  AnthropicSdkAdminPort,
  anthropicAdminClient,
  OctokitSetupPort,
} from "../../setup/claude-oidc-clients.js";
import { detectRepository } from "../../setup/detect.js";
import {
  analyzePulls,
  collectMergedPulls,
  defaultLevelOf,
  parseGitHubRemote,
  renderSuggestion,
} from "../../setup/suggest.js";
import { appManifest, createAppInteractively } from "../../setup/github-app.js";
import {
  DEFAULT_ACTION_REF,
  defaultTriage,
  type LlmChoice,
  OIDC_ENVIRONMENT,
  renderStarterPolicy,
  renderReusableWorkflow,
  reusableWorkflowRef,
  renderWorkflow,
  requiredEnv,
} from "../../setup/starter.js";

const USAGE = `review-orchestrator <command> [options]

Commands:
  init     [--dir <path>] [--triage none|anthropic|openai-compatible|bedrock]
           [--self none|anthropic|openai-compatible|bedrock] [--anthropic-auth key|oidc]
           [--coderabbit auto|yes|no]
           [--maintainer <login>]... [--mode shadow|enforce] [--action-ref <ref>] [--workflow reusable|standalone] [--force]
      Write a starter .review-policy.yaml and workflow into a repository checkout. The policy
      has rules that work anywhere (CI, release and signing files, lockfiles, docs); triage
      uses the --self LLM unless --triage says otherwise (--triage none turns it off).
  init --suggest [--repo <owner/name>] [--limit <n>] [--dir <path>]
      Draft path rules from the last <n> (default 50) merged PRs: changed files by directory
      with the PR count as evidence, and proposed levels (tests L1, docs L0, CI/release L4,
      else default_level). Read-only: prints a rules: block to paste, writes nothing.
  setup-claude-oidc --repo <owner/name> [--environment review-orchestrator] [--branch <default>]
           [--workspace <id>] [--no-workflow-ref] [--apply]
      Claude API through GitHub OIDC: print (dry run, the default) or with --apply create the
      GitHub environment limited to the default branch, its variables, and the Claude
      federation rule. --apply needs a GitHub token with admin on the repository and an
      org:admin token for Anthropic in ANTHROPIC_AUTH_TOKEN (\`ant auth login --scope org:admin\`).
  create-app --webhook-url <url> [--name <name>] [--org <org>] [--out <file>] [--force]
      Create your own GitHub App for the self-hosted server, in your browser, and save
      its credentials to a file only you can read (default .env.review-orchestrator).
  app-manifest --webhook-url <url> [--name <name>]
      Print the App manifest (permissions and events) to create the App by hand.
  validate --policy <file>
      Validate a policy file.
  explain  --repo <owner/name> --pr <n> [--policy <file>] [--no-llm]
      Compute the decision for one PR without side effects and print it.
  replay   --repo <owner/name> [--since <YYYY-MM-DD>] [--limit <n>] [--state closed|all]
           [--policy <file>] [--no-llm] [--out <file.jsonl>]
      Compute decisions for past PRs without side effects (spec §12).
  collect  --repo <owner/name> [--since <YYYY-MM-DD>] [--limit <n>] [--out <file.jsonl>]
      Read the decisions the action recorded in review-gate check runs.
  report   --in <file.jsonl> [--policy <file>] [--external <reviewer,...>]
      Summarise decisions: levels, downgrade classes and promotion recommendations.
  eval-review --cases <file.jsonl> --clone <dir> --policy <file> --reviewer <name>...
           [--judge <name>] [--runs <n>] [--concurrency <n>] [--limit <n>] [--out <file.jsonl>]
           [--report <file.md>]
      Review past commits again with each named LLM reviewer and compare how many known
      problems each reports, and what else it reports. Reads the commits from a clone of the
      cases' repository (fetching those it lacks), never through the GitHub API. Calls the
      model: cases x reviewers x runs (default 1) reviews, plus the judge (default: the first
      reviewer's model). --report appends the result to a file. See eval/README.md.
  worker --repo <owner/name>[,<owner/name>...]
      Do the jobs that \`via: queue\` puts in SQS, on this machine, until stopped (Ctrl+C lets
      the job in progress finish). Needs REVIEW_QUEUE_URL, REVIEW_QUEUE_TABLE, AWS_REGION and
      AWS credentials, a GitHub token that can only read, and what the policy's models need
      (for claude-code: Claude Code, signed in). See docs/queue-worker.md.

Without --policy, the policy is read from each PR's base commit.
The GitHub token is taken from GITHUB_TOKEN, or from \`gh auth token\`.`;

function token(): string {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  try {
    return execFileSync("gh", ["auth", "token"], { encoding: "utf8" }).trim();
  } catch {
    throw new Error("set GITHUB_TOKEN or sign in with `gh auth login`");
  }
}

function requiredEnvVar(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

function repoArg(v: string | undefined): RepoRef {
  const [owner, repo] = (v ?? "").split("/");
  if (!owner || !repo) throw new Error("--repo owner/name is required");
  return { owner, repo };
}

function intArg(v: string | undefined, dflt: number): number {
  if (v === undefined) return dflt;
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`expected a positive integer, got ${v}`);
  return n;
}

function writeJsonl(path: string | undefined, records: DecisionRecord[]): void {
  const text = records.map((r) => JSON.stringify(r)).join("\n") + (records.length ? "\n" : "");
  if (path) writeFileSync(path, text);
  else process.stdout.write(text);
}

/**
 * Unset ${VAR} references get placeholders, so a policy can be validated, or run with
 * --no-llm, without the triage endpoint configured locally.
 */
function placeholderEnv(
  text: string,
  note: (m: string) => void,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  const unset = referencedEnv(text).filter((v) => !env[v]);
  for (const v of unset)
    env[v] = v.endsWith("_URL") ? "https://placeholder.invalid" : "placeholder";
  if (unset.length) note(`unset variables replaced with placeholders: ${unset.join(", ")}`);
  return env;
}

const log = (m: string) => console.error(`[review-orchestrator] ${m}`);

function llmChoice(v: string | undefined, name: string): LlmChoice {
  const c = v ?? "none";
  if (c !== "none" && c !== "anthropic" && c !== "openai-compatible" && c !== "bedrock") {
    throw new Error(`--${name} must be none, anthropic, openai-compatible or bedrock`);
  }
  return c;
}

function gitRemote(dir: string): string {
  try {
    return execFileSync("git", ["-C", dir, "remote", "get-url", "origin"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return "";
  }
}

/** `init --suggest`: reads merged pull requests, prints a draft, writes nothing. */
async function suggestRules(values: {
  dir?: string;
  repo?: string;
  limit?: string;
  policy?: string;
}): Promise<void> {
  const dir = values.dir ?? ".";
  const repo = values.repo ? repoArg(values.repo) : parseGitHubRemote(gitRemote(dir));
  if (!repo) throw new Error("--repo owner/name is required (no GitHub origin remote found)");
  const limit = intArg(values.limit, 50);
  const policyFile = values.policy ?? join(dir, ".review-policy.yaml");
  const defaultLevel = defaultLevelOf(
    existsSync(policyFile) ? readFileSync(policyFile, "utf8") : null,
  );
  const pulls = await collectMergedPulls(new OctokitPort(token()), repo, limit, log);
  if (pulls.length === 0)
    throw new Error(`no merged pull requests found in ${repo.owner}/${repo.repo}`);
  console.log(renderSuggestion(analyzePulls(pulls, defaultLevel), { repo, limit, defaultLevel }));
}

async function setupClaudeOidc(values: {
  repo?: string;
  environment?: string;
  branch?: string;
  workspace?: string;
  "no-workflow-ref"?: boolean;
  apply?: boolean;
}): Promise<void> {
  const gh = new OctokitSetupPort(token());
  const facts = await gh.getRepository(repoArg(values.repo));
  // Use GitHub's spelling: OIDC claims compare case-sensitively with what the user typed.
  const repo = { owner: facts.owner, repo: facts.name };
  const input: SetupInput = {
    repo,
    environment: values.environment ?? OIDC_ENVIRONMENT,
    branch: values.branch ?? facts.defaultBranch,
    ownerId: facts.ownerId,
    repoId: facts.repoId,
    subjectHasIds: facts.subjectHasIds,
    pinWorkflow: !values["no-workflow-ref"],
  };
  const rule = buildRuleSpec(input);
  if (!values.apply) {
    console.log(renderPlan(input, rule, values.workspace ?? null));
    return;
  }
  const result = await applySetup(
    input,
    values.workspace,
    gh,
    new AnthropicSdkAdminPort(anthropicAdminClient(process.env)),
    (m) => console.log(m),
  );
  console.log(
    `\nDone: rule ${result.ruleId} in organization ${result.organizationId}. Verify it from the real workflow (commit the workflow to ${input.branch} first):\n  gh workflow run review-orchestrator.yml -f check-claude-auth=true`,
  );
}

function initRepository(values: {
  dir?: string;
  triage?: string;
  self?: string;
  "anthropic-auth"?: string;
  coderabbit?: string;
  maintainer?: string[];
  mode?: string;
  "action-ref"?: string;
  workflow?: string;
  force?: boolean;
}): void {
  const dir = values.dir ?? ".";
  const found = detectRepository(dir);
  const cr = values.coderabbit ?? "auto";
  if (!["auto", "yes", "no"].includes(cr)) throw new Error("--coderabbit must be auto, yes or no");
  const mode = values.mode ?? "shadow";
  if (mode !== "shadow" && mode !== "enforce") throw new Error("--mode must be shadow or enforce");
  const anthropicAuth = values["anthropic-auth"] ?? "key";
  if (anthropicAuth !== "key" && anthropicAuth !== "oidc") {
    throw new Error("--anthropic-auth must be key or oidc");
  }
  const self = llmChoice(values.self, "self");
  // Triage decides the level of files no rule names, so it is on whenever an LLM is chosen;
  // --triage none turns it off.
  const triage = defaultTriage(
    values.triage === undefined ? undefined : llmChoice(values.triage, "triage"),
    self,
  );
  const opts = {
    mode,
    anthropicAuth,
    triage,
    self,
    coderabbit: cr === "auto" ? found.coderabbit : cr === "yes",
    maintainers: (values.maintainer ?? []).map((m) => m.replace(/^@/, "")),
    lockfiles: found.lockfiles,
    bots: found.bots,
  } as const;
  const actionRef = values["action-ref"] ?? DEFAULT_ACTION_REF;
  const workflowKind = values.workflow ?? "reusable";
  if (workflowKind !== "reusable" && workflowKind !== "standalone") {
    throw new Error("--workflow must be reusable or standalone");
  }

  const policy = renderStarterPolicy(opts);
  // Never write a policy that would fail to load.
  const env = Object.fromEntries(
    referencedEnv(policy).map((v) => [v, v.endsWith("_URL") ? "https://placeholder.invalid" : "x"]),
  );
  loadPolicy(policy, env);

  const files: [string, string][] = [
    [".review-policy.yaml", policy],
    [
      ".github/workflows/review-orchestrator.yml",
      (workflowKind === "reusable" ? renderReusableWorkflow : renderWorkflow)(actionRef, opts),
    ],
  ];
  for (const [rel, text] of files) {
    const path = join(dir, rel);
    if (existsSync(path) && !values.force) {
      console.log(`skip   ${rel} (exists; use --force to overwrite)`);
      continue;
    }
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    console.log(`write  ${rel}`);
  }

  const { secrets, variables, oidcVariables, bedrock } = requiredEnv(opts);
  console.log("");
  console.log(
    `Detected: lockfiles ${found.lockfiles.join(", ") || "none"}; CodeRabbit ${found.coderabbit ? "yes" : "no"}; bots ${found.bots.join(", ") || "none"}`,
  );
  const steps = [
    "Add rules to .review-policy.yaml for the parts of this repository that need more review; the starter rules cover CI, release and signing files, lockfiles and docs. `init --suggest` drafts rules from recent merged PRs.",
  ];
  if (opts.triage !== "none" && values.triage === undefined) {
    steps.push(
      "Triage is on, using the same LLM as the self reviewer (--triage none turns it off).",
    );
  }
  if (secrets.length) steps.push(`Add repository secrets: ${secrets.join(", ")}`);
  if (variables.length) steps.push(`Add repository variables: ${variables.join(", ")}`);
  if (oidcVariables.length) {
    steps.push(
      `Claude API through GitHub OIDC: run \`review-orchestrator setup-claude-oidc --repo <owner>/<repo>\` (add --apply to create it) to set up the environment review-orchestrator (deployment branches: default branch), the workload identity federation rule in the Claude Console and the variables ${oidcVariables.join(", ")}; or do it by hand (ANTHROPIC_WORKSPACE_ID too if the rule spans workspaces). Verify it with: gh workflow run review-orchestrator.yml -f check-claude-auth=true. See docs/anthropic-oidc.md.`,
    );
  }
  if (bedrock) {
    steps.push(
      "Amazon Bedrock: create an IAM role trusted through GitHub OIDC, create the environment review-orchestrator (deployment branches: default branch), and set the variables AWS_ROLE_ARN and AWS_REGION there. See docs/bedrock.md.",
    );
  }
  steps.push(
    `Pin ${workflowKind === "reusable" ? reusableWorkflowRef(actionRef) : actionRef} in the workflow to a commit SHA once you have tried it.`,
  );
  steps.push(
    "On a public repository, allow pull_request_target for this workflow: Settings > Actions > Policies, a new active policy that targets .github/workflows/review-orchestrator.yml, with Restrict events allowing pull_request_target, pull_request_review, issue_comment and workflow_dispatch. GitHub blocks pull_request_target there by default since 2026-12-02, and the run then fails at startup with no job. The README has a gh api command that creates the policy.",
  );
  steps.push(
    "Commit both files to the default branch. The policy is read from the base branch, so it applies to pull requests opened after the merge.",
  );
  console.log("Next:");
  steps.forEach((step, i) => console.log(`  ${i + 1}. ${step}`));
}

async function main(argv: string[]): Promise<void> {
  const [command, ...rest] = argv;
  const { values } = parseArgs({
    args: rest,
    options: {
      repo: { type: "string" },
      pr: { type: "string" },
      policy: { type: "string" },
      "no-llm": { type: "boolean", default: false },
      since: { type: "string" },
      limit: { type: "string" },
      state: { type: "string" },
      out: { type: "string" },
      in: { type: "string" },
      external: { type: "string" },
      cases: { type: "string" },
      reviewer: { type: "string", multiple: true },
      judge: { type: "string" },
      clone: { type: "string" },
      report: { type: "string" },
      runs: { type: "string" },
      concurrency: { type: "string" },
      dir: { type: "string" },
      triage: { type: "string" },
      self: { type: "string" },
      "anthropic-auth": { type: "string" },
      coderabbit: { type: "string" },
      maintainer: { type: "string", multiple: true },
      mode: { type: "string" },
      "action-ref": { type: "string" },
      workflow: { type: "string" },
      force: { type: "boolean", default: false },
      environment: { type: "string" },
      branch: { type: "string" },
      workspace: { type: "string" },
      "no-workflow-ref": { type: "boolean", default: false },
      apply: { type: "boolean", default: false },
      suggest: { type: "boolean", default: false },
      "webhook-url": { type: "string" },
      name: { type: "string" },
      org: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
    allowPositionals: false,
  });
  if (!command || values.help || command === "help") {
    console.log(USAGE);
    return;
  }
  const policyText = values.policy ? readFileSync(values.policy, "utf8") : undefined;
  // With a local policy, the files it refers to are read next to it.
  const policyDir = values.policy ? dirname(values.policy) : ".";
  const readLocalFile = (path: string) => {
    const full = join(policyDir, path);
    return existsSync(full) ? readFileSync(full, "utf8") : null;
  };
  const noLlm = values["no-llm"] ?? false;
  const runEnv = noLlm && policyText ? placeholderEnv(policyText, log) : process.env;

  switch (command) {
    case "create-app": {
      const webhookUrl = values["webhook-url"];
      if (!webhookUrl)
        throw new Error(
          "--webhook-url is required (where your server receives webhooks, ending in /webhook)",
        );
      const out = values.out ?? ".env.review-orchestrator";
      const app = await createAppInteractively({
        name: values.name ?? "review-orchestrator",
        webhookUrl,
        ...(values.org ? { org: values.org } : {}),
        out,
        force: values.force ?? false,
        log: (m) => console.log(m),
      });
      console.log(`\nCreated ${app.slug} (id ${app.id}). Credentials saved to ${out} (mode 600).`);
      console.log("Next:");
      console.log(`  1. Install it on your repositories: ${app.html_url}/installations/new`);
      console.log(
        `  2. Set ALLOWED_REPOS in ${out}, then give these values to your server as environment variables or secrets.`,
      );
      console.log(`  3. Keep ${out} out of git.`);
      return;
    }
    case "app-manifest": {
      const webhookUrl = values["webhook-url"];
      if (!webhookUrl) throw new Error("--webhook-url is required");
      console.log(
        JSON.stringify(
          appManifest({ name: values.name ?? "review-orchestrator", webhookUrl }),
          null,
          2,
        ),
      );
      return;
    }
    case "setup-claude-oidc": {
      await setupClaudeOidc(values);
      return;
    }
    case "init": {
      if (values.suggest) await suggestRules(values);
      else initRepository(values);
      return;
    }
    case "validate": {
      if (!policyText) throw new Error("--policy is required");
      const { policy, hash } = loadPolicy(policyText, placeholderEnv(policyText, console.log));
      const instructionsPath = policy.triage?.prompt?.instructions_path;
      if (instructionsPath && readLocalFile(instructionsPath) === null) {
        throw new Error(
          `triage.prompt.instructions_path: ${instructionsPath} does not exist next to the policy`,
        );
      }
      for (const [name, cfg] of Object.entries(policy.reviewers)) {
        const path = "prompt" in cfg ? cfg.prompt?.instructions_path : undefined;
        if (path && readLocalFile(path) === null) {
          throw new Error(
            `reviewers.${name}.prompt.instructions_path: ${path} does not exist next to the policy`,
          );
        }
      }
      console.log(
        `ok: ${hash}\nmode ${policy.mode}, ${policy.rules.length} rules, ${Object.keys(policy.reviewers).length} reviewers, ${policy.downgrade?.classes.length ?? 0} downgrade classes`,
      );
      return;
    }
    case "explain": {
      const gh = new OctokitPort(token());
      const result = await handlePullRequest({
        gh,
        repo: repoArg(values.repo),
        number: intArg(values.pr, 0),
        env: runEnv,
        ...(policyText ? { policyText, readLocalFile } : {}),
        dryRun: true,
        noLlm,
        log,
      });
      console.log(
        renderSummary(result.decision).replace(/\n<!-- review-orchestrator:decision:.*-->$/, ""),
      );
      return;
    }
    case "replay": {
      const gh = new OctokitPort(token());
      const repo = repoArg(values.repo);
      const state = (values.state ?? "closed") as "closed" | "all";
      const numbers = await gh.listPullNumbers(repo, {
        state,
        limit: intArg(values.limit, 50),
        ...(values.since ? { since: values.since } : {}),
      });
      const records: DecisionRecord[] = [];
      const labellers = new Map<string, boolean>();
      for (const number of numbers) {
        try {
          const pull = await gh.getPull(repo, number);
          const r = await handlePullRequest({
            gh,
            repo,
            number,
            env: runEnv,
            ...(policyText ? { policyText, readLocalFile } : {}),
            dryRun: true,
            noLlm,
            log,
          });
          let feedback: DecisionRecord["feedback"];
          try {
            feedback = await collectFeedback(gh, repo, number, pull.authorLogin, labellers);
          } catch (e) {
            log(`#${number}: no reviewer feedback (${(e as Error).message})`);
          }
          records.push({
            decision: r.decision,
            labels: pull.labels,
            merged: pull.mergedAt !== null,
            ...(feedback && feedback.length > 0 ? { feedback } : {}),
            source: "replay",
          });
          log(
            `#${number}: ${r.decision.rule.level} -> ${r.decision.resolution.finalLevel} (${r.decision.resolution.downgrade.reason})`,
          );
        } catch (e) {
          log(`#${number}: skipped (${(e as Error).message})`);
        }
      }
      writeJsonl(values.out, records);
      return;
    }
    case "collect": {
      const gh = new OctokitPort(token());
      const repo = repoArg(values.repo);
      const numbers = await gh.listPullNumbers(repo, {
        state: "all",
        limit: intArg(values.limit, 200),
        ...(values.since ? { since: values.since } : {}),
      });
      const records: DecisionRecord[] = [];
      for (const number of numbers) {
        const pull = await gh.getPull(repo, number);
        const run = await gh.findCheckRun(repo, pull.headSha, CHECK_NAME);
        const decision = extractDecision(run?.summary);
        if (!decision) continue;
        records.push({
          decision,
          labels: pull.labels,
          merged: pull.mergedAt !== null,
          source: "check_run",
        });
      }
      log(
        `collected ${records.length} decisions from ${numbers.length} PRs (latest head commit only)`,
      );
      writeJsonl(values.out, records);
      return;
    }
    case "report": {
      if (!values.in) throw new Error("--in is required");
      const records = readFileSync(values.in, "utf8")
        .split("\n")
        .filter((l) => l.trim())
        .map((l) => JSON.parse(l) as DecisionRecord);
      const policy = policyText
        ? loadPolicy(policyText, placeholderEnv(policyText, log)).policy
        : undefined;
      const external = (values.external ?? "coderabbit").split(",").filter(Boolean);
      console.log(renderReport(buildReport(records, policy), external));
      return;
    }
    case "worker": {
      const repos = (values.repo ?? "").split(",").map((r) => r.trim());
      for (const r of repos) repoArg(r);
      const queue = new AwsQueue({
        adapter: "sqs",
        region: requiredEnvVar("AWS_REGION"),
        queue_url: requiredEnvVar("REVIEW_QUEUE_URL"),
        table: requiredEnvVar("REVIEW_QUEUE_TABLE"),
        wait_minutes: 20,
      });
      // Not `gh auth token`: that one can usually write, and the worker must not.
      const gh = new OctokitPort(requiredEnvVar("GITHUB_TOKEN"));
      const stop = new AbortController();
      for (const signal of ["SIGINT", "SIGTERM"] as const) {
        process.once(signal, () => {
          log("stopping; a job in progress is finished first (press Ctrl+C again to drop it)");
          stop.abort();
        });
      }
      const timestamped = (m: string) => log(`${new Date().toISOString()} ${m}`);
      timestamped(`worker started for ${repos.join(", ")}`);
      await runWorker({
        queue,
        work: (job) =>
          work(job, {
            gh,
            env: process.env,
            repos,
            llm: (c, own) => createLlmClient(c, process.env, own),
            log: timestamped,
          }),
        signal: stop.signal,
        log: timestamped,
        sleep: (ms) => setTimeout(ms, undefined, { signal: stop.signal }).catch(() => undefined),
      });
      return;
    }
    case "eval-review": {
      if (!values.cases || !values.clone || !policyText || !values.reviewer?.length) {
        throw new Error("--cases, --clone, --policy and --reviewer are required");
      }
      const { policy } = loadPolicy(policyText, process.env);
      const instructions: Record<string, string> = {};
      for (const [name, cfg] of Object.entries(policy.reviewers)) {
        const path = "prompt" in cfg ? cfg.prompt?.instructions_path : undefined;
        const text = path ? readLocalFile(path) : undefined;
        if (text === null) throw new Error(`${path} does not exist next to the policy`);
        if (text !== undefined) instructions[name] = text;
      }
      // In GitHub Actions the run can sign in to Claude with OIDC, as the Action does. The
      // clients look for a credential when they are built, so this comes first.
      const identity = await provideAnthropicIdentityToken(process.env);
      try {
        const names = values.reviewer;
        const judgeName = values.judge ?? values.reviewer[0] ?? "";
        const judgeConfig = policy.reviewers[judgeName];
        if (!judgeConfig || !("model" in judgeConfig)) {
          throw new Error(`${judgeName} is not an LLM reviewer of this policy`);
        }
        const adaptersFor = (own?: OwnWork) => {
          const llm = (c: LlmConfig) => createLlmClient(c, process.env, own);
          const adapters = buildAdapters(policy, process.env, llm, log, instructions);
          const reviewers = new Map<string, SelfReviewer>();
          for (const name of names) {
            const adapter = adapters.get(name);
            if (!(adapter instanceof SelfReviewer)) {
              throw new Error(`${name} is not a usable LLM reviewer of this policy`);
            }
            reviewers.set(name, adapter);
          }
          return { reviewers, judge: llm(judgeConfig) };
        };
        // Claude Code takes a proof per pull request; other setups are checked before the
        // first case.
        const needsProof = [...names, judgeName].some(
          (n) => policy.reviewers[n]?.adapter === "claude-code",
        );
        const shared = needsProof ? undefined : adaptersFor();
        const gh = needsProof ? new OctokitPort(token()) : undefined;
        const cases = parseCases(readFileSync(values.cases, "utf8"));
        if (new Set(cases.map((c) => c.repo)).size > 1) {
          throw new Error("the cases must all be from the repository of --clone");
        }
        const out = values.out;
        if (out) writeFileSync(out, "");
        const records = await runEvaluation({
          cases: cases.slice(0, intArg(values.limit, cases.length)),
          reviewers: names,
          modelsFor: async (c) => {
            if (!gh) return shared ?? adaptersFor();
            const pull = { repo: repoArg(c.repo), number: c.pr, headSha: c.head };
            return adaptersFor(await OwnWork.verify(gh, pull));
          },
          policy,
          source: new CloneSource(values.clone),
          runs: intArg(values.runs, 1),
          concurrency: intArg(values.concurrency, 2),
          log,
          ...(out ? { onRecord: (r) => appendFileSync(out, `${JSON.stringify(r)}\n`) } : {}),
        });
        const report = renderEvaluation(records);
        if (values.report) appendFileSync(values.report, `${report}\n`);
        else console.log(report);
        if (records.every((r) => r.error !== undefined)) process.exitCode = 1;
      } finally {
        identity.stop();
      }
      return;
    }
    default:
      throw new Error(`unknown command "${command}"\n\n${USAGE}`);
  }
}

main(process.argv.slice(2)).catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : String(e));
  process.exitCode = 1;
});
