# review-orchestrator (working name)

English | [日本語](README.ja.md)

> Prototype. Not released yet; interfaces and the policy format will change.

A vendor-neutral control plane for code review. It decides, per pull request, **who
needs to review it**: nobody (CI only), a cheap LLM reviewer, an external review service
such as CodeRabbit, a maintainer, or a combination. It then gates the merge on that plan.

It does not try to be a better reviewer. It spends review capacity where review is needed,
and it measures whether it can safely hand more of that decision to AI.

- Spec (Japanese): [docs/mvp-spec.md](docs/mvp-spec.md)
- Design doc and decision records (Japanese): [docs/design.md](docs/design.md), [docs/adr](docs/adr/README.md)
- Example policy and workflow for a fictional project: [examples/acme-bookmarks](examples/acme-bookmarks)

## How a decision is made

The orchestrator gives every pull request a **review level**, L0 to L4: how much review it
gets. L0 is CI only and L4 is the most review the policy asks for. Each repository decides
what the levels mean. They can follow risk, or how much design judgment a change carries.
The policy maps each level to a strategy (who reviews), labels the pull request
`review:L0`–`review:L4`, and the `review-gate` check run shows the level with its meaning
(`triage.prompt.levels`, or the built-in descriptions). The check shows as "in progress" as soon as
the run starts and is completed with the decision (or marked failed if the run fails).

```mermaid
flowchart TD
    event["PR event"] --> context["Collect context through the API<br/>(the PR is never checked out)"]
    context --> rules["Path rules<br/>rule level L0–L4, floor, require_human"]
    rules --> triage["LLM triage<br/>proposed level"]
    rules --> checkers["Deterministic checkers<br/>(always run, independent of the LLM)"]
    triage -- "higher" --> final["Final level"]
    triage -- "same, lower, or failed" --> classes{"A downgrade class matches?"}
    checkers --> classes
    classes -- "no" --> keep["Keep the rule level"]
    classes -- "yes" --> gate{"Trusted author,<br/>within floor and max_steps,<br/>stage allows it?"}
    gate -- "no" --> keep
    gate -- "shadow: record only" --> keep
    gate -- "sampled / trusted" --> final
    keep --> final
    final --> strategy["Run the strategy for that level<br/>skip / review / cascade / fallback"]
    strategy --> publish["review-gate check run + labels<br/>(decision embedded as JSON)"]
```

The rule that holds this together:

**The LLM may raise the review level freely. It may lower it only with evidence that does not
depend on the LLM, or with a track record.**

A downgrade is applied only when all of these hold:

1. a _downgrade class_ matches. There are two kinds:
   - evidence classes (`requires: [lockfile_only]`, ...) match when every listed checker
     passes on the diff. The LLM's output plays no part, so these downgrades are
     **deterministic**: the same PR and policy always give the same level;
   - the judgment class (`requires: []`) matches only when the LLM proposed a lower level.
     It exists to measure the model's judgment before trusting it;
2. the author is trusted (configured associations, or an allow-listed bot);
3. the level stays at or above the rule's `floor` and drops at most `max_steps`;
4. the class's **stage** allows it.

An LLM proposal to raise the level always wins over a downgrade.

Stages implement earned autonomy:

| stage     | downgrade             | audit                                                               |
| --------- | --------------------- | ------------------------------------------------------------------- |
| `shadow`  | recorded, not applied | the original-level review runs anyway, which is the comparison data |
| `sampled` | applied               | `sampled_rate` of PRs also get the original-level review            |
| `trusted` | applied               | `trusted_rate` of PRs also get the original-level review            |

Promotion is a human decision: `report` recommends it, and a maintainer changes the
policy in a PR (which is itself L4). Demotion is automatic: a PR labelled `review-miss`
together with `rv:class:<name>` demotes that class one stage, but never below `shadow`.

Failures fail toward the rules, never toward "skip": a broken triage call, invalid output,
or an error while counting misses keeps the rule level. When that level has no reviewer
(`type: skip`), nobody would have checked whether the change needs one, so the gate waits
for a maintainer's approval. The next pull request run or manual run for the same commit
asks triage again, which is the only way on in a repository without a `human` reviewer ([ADR 0029](docs/adr/0029-model-outage-waits-for-a-maintainer.md)).

### Tuning how the LLM judges the review level

When triage raises the level above the path rules, the orchestrator keeps one comment on the
pull request saying so: the rule level, the new level and the model's reasons (mentions and
markup neutralized). It is updated in place on new commits and becomes a short note when a
later commit is no longer raised.

While the gate waits for a maintainer (`enforce` mode), the orchestrator also keeps one comment on
the pull request saying how to approve: the methods that work for this pull request and, when
comment approval is allowed, the exact `/review-orchestrator approve <sha>` command for the
current commit. When a new commit needs approval again it is posted anew at the end of the
conversation (and the earlier one deleted), so the maintainer sees it; on the same commit it
is edited, and it becomes a short note once approved.

Whether the author may approve their own pull request is a policy choice, `approval.self`:

```yaml
approval:
  human: [review, comment]
  self: except_policy # never | except_policy | always
```

- `except_policy` (default): the author's own approval counts, except on changes to the review
  policy and to the triage and reviewer instructions, where comments never count. A sole
  maintainer merges those by an admin bypass of the branch rules.
- `always`: the author's own approval counts on every change, and the author's
  `/review-orchestrator approve <sha>` comment counts on policy and instruction changes too (other
  maintainers' comments still do not count there; they approve by review). The trade-off:
  anything that can post comments as the maintainer, including a coding agent running under the
  maintainer's account, can approve the maintainer's own pull requests, including changes to the
  review policy itself. Choose it when agents use their own identities, or when you accept that.
- `never`: the author's own approval never counts (comment or Approve button); another maintainer
  must approve. Use it for teams with more than one maintainer.

`approval.bot` and `bot_approves_require_human` are not affected: by default the bot never
approves policy or instruction changes, so a branch rule that requires an approving review
needs another maintainer's review or an admin bypass. With
`approval.bot_approves_policy_changes: true` (and `bot: when_gate_passes`), the bot approves them
once the gate passes and a maintainer has approved the current commit, by any method this
setting accepts; it never approves one without that approval, and `bot_approves_require_human`
does not change that. Give the `policy-self` rule `require_human` so the gate itself waits for
the approval ([ADR 0018](docs/adr/0018-bot-carries-maintainer-approval-of-policy-changes.md)).
The approval guidance comment and the gate reason follow `approval.self`.

Each repository can change how the model judges the review level with `triage.prompt`:

```yaml
triage:
  adapter: openai-compatible
  # ...
  prompt:
    levels: # replace the description of individual levels
      L3: "high; anything that touches billing or invoices."
    instructions: | # add guidance
      Changes to retry logic are at least L3.
    instructions_path: .github/review-triage.md # longer guidance in a file
```

The guidance is inserted, fenced, between fixed rules that it cannot change: a raise
always wins, a lower proposal is only recorded unless the policy allows it, text from the
PR author is never instructions, and the output format is fixed. So guidance changes the
model's judgment, but it cannot make a downgrade apply. The instructions file is read from
the base branch, is part of the policy hash, and any PR that changes it is treated as L4.

#### Ask a decision model first

A decision model answers with a probability per level instead of text, at a small part of an
LLM's price. `triage.decision_model` asks one before the triage LLM, with the same guidance,
and the LLM decides only where the decision model is not sure enough
([ADR 0022](docs/adr/0022-decision-model-before-the-triage-llm.md)):

```yaml
triage:
  adapter: anthropic
  model: claude-sonnet-5-6
  decision_model:
    adapter: gemini-decisions
    model: gemini-decision-2
    api_key_secret: GEMINI_API_KEY # the default
    min_confidence: 0.9 # the default; below it the LLM decides
    stage: shadow # the default; or trusted
```

Start with `stage: shadow`: both answer, the LLM's result is used, and the decision model's
answer is recorded. `report` then shows, per threshold, how many pull requests the decision
model would have decided, how often it chose a lower level than the LLM, and how often it
would have dropped the LLM's request for a maintainer. Pick
`min_confidence` from that and move to `trusted`; a stated probability of 0.9 is not proof of
90% accuracy on your pull requests. With `trusted`, the LLM is skipped when the decision model
is sure, and asked when it is unsure, fails or has no API key. The rules, floors and downgrade
classes apply to both the same way. A decision model writes no reasons, so a level it raises
is explained only by its probability. The title, description and diff are sent to the
provider (`model_input.exclude` applies).

### Who must approve is separate from the review level

The review level says how much review a change needs. Who must approve is a separate setting: `require_human`
on a rule, on a strategy, or from triage.

Set `triage.require_human: true` to let triage ask for a maintainer. The model then returns
`requires_maintainer` for changes that need a maintainer's judgment whatever their level,
for example unsafe code or FFI in a file no path rule covers. The flag can only add a
maintainer. It never removes one that a rule or strategy requires, and a failed triage never
sets it. It needs a reviewer with `adapter: human`, like any `require_human`. The check run
shows "Maintainer required by triage" with the triage reasons.

```yaml
triage:
  adapter: openai-compatible
  # ...
  require_human: true
```

A rule's `require_human` can be lifted for a bot's version bumps with `waive_human`. It
applies only when every matched rule that asks for a maintainer has a waiver listing the
author (bot logins only), every checker in `requires` passes, and every commit is the
author's own with a signature GitHub verified. The strategy's `require_human` and triage
still apply. `stage: shadow` (the default) records the result in the check run without
lifting anything; `trusted` lifts it. `action_ref_only` passes when every changed line
moves an existing action to another ref, in workflow files and in `actions.lock`.

```yaml
rules:
  - name: workflows
    paths: [".github/workflows/**", ".github/actions/**"]
    level: L1
    require_human: true
    waive_human:
      authors: ["dependabot[bot]"]
      requires: [action_ref_only]
      stage: shadow
```

### Claude decides, a maintainer merges

The `self` reviewer also returns a verdict, `approve` or `request_changes`, with a short reason, shown at the top of its review. A verdict that is not exactly `approve` counts as `request_changes`. Once the required reviews are done, the gate is `action_required` (neutral in shadow mode) if any of them requested changes; in a cascade every completed step counts. Reviewers without a verdict (CodeRabbit) are not held by this, and `block_on` keeps working beside it. `approval.bot: when_gate_passes` approves when the gate passes, so the bot approval follows Claude's verdict. Findings that do not hold the gate do not stop the approval; its text gives their number and highest severity.

For a repository with a single maintainer, `approval.human: [merge]` makes merging the maintainer's approval: the gate never waits for one, `require_human` and `block_on` holds are recorded as `humanAtMerge`, and the bot does not approve those decisions (set `approval.bot_approves_require_human: true` to allow it; policy and prompt changes are bot-approved only with `approval.bot_approves_policy_changes: true` and a maintainer's explicit approval). Add `closed` to the workflow's `pull_request_target` types and the Action records the merge, with each reviewer's verdict, in the decision log; `report` counts merges after `approve` and merges against `request_changes`. See [ADR 0016](docs/adr/0016-claude-verdict-and-merge-as-human-approval.md).

```yaml
approval:
  bot: when_gate_passes
  human: [merge]
```

### Guiding the `self` reviewer

An LLM reviewer can take the same `prompt` (`instructions`, `instructions_path`; no
`levels`) and, optionally, more context than the diff:

```yaml
reviewers:
  self:
    adapter: anthropic
    model: claude-opus-5-5
    prompt:
      instructions_path: .github/review-guidance.md # read from the base branch
    context:
      full_files: true # also send changed files as they are after the change (default false)
```

Guidance is fenced between the fixed review rules, like the triage guidance; the file is
part of the policy hash and a PR that changes it is L4. `full_files` adds the content of
changed files at the head commit after the diff, inside the same `max_patch_chars` budget
(files that do not fit are left out). Files matching `model_input.exclude` are never fetched
or sent.

A diff that does not fit in `max_patch_chars` is not cut off for a Claude reviewer: the message
marks the files whose diff is missing, and the reviewer reads them with a tool (`read_diff`, up to
400,000 characters per review). It is reminded once if it answers before it has read everything.
If files are still unread, the gate waits for a maintainer and names them.
`context: { inline_patch_chars: 100000 }` puts less of the diff (and of `full_files`) in the
message and leaves the rest of the diff to that tool; the default is `max_patch_chars`. See [ADR 0025](docs/adr/0025-read-the-diff-with-tools.md).

On a machine of your own, `adapter: claude-code` runs the reviewer or the triage through the
Claude Code program signed in there, so it counts toward that Claude plan's usage limits instead
of API billing. It gets no built-in tools, settings or credentials, only the review's own
read-only tools. It works only on pull requests of the person whose GitHub token the machine has
([ADR 0033](docs/adr/0033-claude-code-requires-proof-of-own-work.md)). When the plan's limit is used up the step is unavailable; it never falls back to
an API key. GitHub-hosted runners have no such sign-in. See
[ADR 0030](docs/adr/0030-claude-code-as-a-model-client.md).

With `via: queue` the runs stay on GitHub Actions and only the model calls go to your machine, through
an SQS queue. Any model adapter can use it, also a local model behind `openai-compatible`. See
[docs/queue-worker.md](docs/queue-worker.md).

For a model that can call tools, set `tool_calls: true` on an `openai-compatible` reviewer, so it can
read the repository like the Claude reviewers. `context_tokens` is the context the server runs the
model with: the review stops reading before it is full, and what was not read waits for a
maintainer. `reasoning_effort`, `max_output_tokens` and `timeout_seconds` (default 120 per answer)
are optional, and so is `api_key_secret` for a server without a key. See
[ADR 0034](docs/adr/0034-repository-tools-for-openai-compatible-models.md).

The `self` reviewer posts only findings it has verified (precision over recall). Each finding
quotes the exact lines it is about, and a deterministic filter drops findings whose quote is not
in the diff (or in a file the reviewer read), that ask the author to "confirm" or "verify"
something, or that are info-level; the dropped counts go in the step note. The verdict is the
model's and is not recomputed from what survives. Claude reviewers (`anthropic`, `bedrock`, `claude-code`) can
also read the repository read-only at the PR head (`list_files`, `read_file`, `search`) before
claiming something is missing outside the diff, within 20 tool calls and 200 KB per review
(`tools: { repository: false }` turns it off, `tools: { max_calls: N }` changes the budget; an
`openai-compatible` reviewer has them only with `tool_calls: true`, see below). Paths matching
`model_input.exclude` are invisible to the tools. `search` covers every file up to 1 MB: the head
is downloaded once as an archive and read in memory, never unpacked or run. When GitHub does not
return code the reviewer asked for (for example at the API rate limit), its approval does not
count: the step is unavailable and the next reviewer or the fallback takes over. If that only
has a CodeRabbit review of an earlier commit, the gate waits for a maintainer
([ADR 0021](docs/adr/0021-unreadable-code-is-not-a-review.md)). On a re-review the reviewer is given its
earlier findings and the author's replies (fenced as untrusted): an answered or resolved
finding is not repeated without new evidence, severity does not rise without it, and a finding
still open on the same line is posted as a reply in its thread. See
[ADR 0017](docs/adr/0017-verified-findings-with-repository-tools.md).

A rebase that leaves the patch unchanged is not reviewed again: when a new head has the same
change (hunk line numbers ignored) and policy as an earlier head, that head's completed
reviews carry over ("unchanged since `abc1234`") and the gate and bot approval are evaluated
for the new head. A file without a patch, or a truncated file list, always gets a new review.

### Two-stage review and repository rules

Three options are meant to help an LLM reviewer miss less. All are off by default
([ADR 0020](docs/adr/0020-two-stage-review-and-repository-rules.md),
[ADR 0027](docs/adr/0027-check-the-change-against-its-intent.md)):

```yaml
reviewers:
  self:
    adapter: anthropic
    model: claude-opus-5-5
    passes: two_stage # default: single
    context:
      intent: true
      guidelines:
        agents_md: true # the default once `guidelines` is set
        files:
          - path: .agents/rules/documentation.md
            paths: ["docs/**"]
```

- `passes: two_stage` first lists suspected problems broadly, then checks each one in a second
  pass. Only what the second pass verified is posted, under the same evidence rules. It costs
  about twice the time and tokens. If the first pass fails, the review goes on as a single pass.
- `context.guidelines` sends the repository's own rules: the `AGENTS.md` of each changed file's
  directory and of the directories above it, plus each entry of `files` whose `paths` match a
  changed file. They are read from the base commit, so a pull request cannot change the rules it
  is reviewed by. Paths matching `model_input.exclude` are never sent. The step note names the
  rules that were sent and those left out (over 60,000 characters, or missing).
- `context.intent` adds the commit messages and up to three issues of the same repository that the
  description links with a keyword (`Closes #12`, `Part of #7`), and has the reviewer check what
  they promise against the code. They are claims to check: "tested" or "out of scope" never makes
  a finding go away. The step note counts the checks.

### Sending only changed files on later reviews

By default every push sends the whole diff again. With `context.rereview: changed_files` a later
review gets the diff of the files that changed since this reviewer last read them; the others are
listed as read, and it can open them with `read_diff`
([ADR 0028](docs/adr/0028-send-changed-files-only-on-rereview.md)). What was read is recorded in a
hidden line of the review. The whole diff is sent when the record is missing, when no file
changed, or when repository tools are off.

To see whether an option helps before you turn it on, run past commits through both reviewers
with `eval-review` ([eval/README.md](eval/README.md)).

### Asking a maintainer about large changes

A large change often carries design decisions. `require_human_above` makes the gate wait for a
maintainer above a size, whatever the level and whatever the reviewers say. It is off by default
([ADR 0026](docs/adr/0026-maintainer-for-unread-and-large-changes.md)):

```yaml
require_human_above:
  changed_lines: 1000 # added plus deleted
  changed_files: 60 # either limit is enough; set one or both
  exclude: ["docs/**", "**/*.md"] # generated files and documents, for example
```

`paths.lockfiles` never count. The level and the reviewers stay as they are. An approval covers one
commit, so a new push needs a new one.

### Using the models only for your own pull requests

A reviewer that runs on your personal Claude plan (`claude-code`) should not work on other
people's contributions. `model_use` limits triage and the model reviewers to listed authors
([ADR 0031](docs/adr/0031-models-only-for-listed-authors.md)); without it they run for everyone:

```yaml
model_use:
  authors: [your-login] # who opened the pull request; bots with their [bot] suffix
  commit_authors: [claude] # whose commits those pull requests may also contain
```

Any other pull request, and one of yours with a commit by someone else, keeps the level of the
path rules and waits for a maintainer whatever that level is. CodeRabbit is still asked, but its
review alone does not pass the gate. Dependabot and other bots count as others unless listed.

### Holding the gate on serious findings

By default `review-gate` passes once the required reviews are done, whatever they found. Add `block_on` to a `review` or `cascade` strategy to change that: the gate passes when the required reviews are done and none of them reported a finding at or above `min_severity` (default `high`), and a maintainer's approval clears a blocking finding. Without approval the gate is `action_required` (neutral in shadow mode), so `approval.bot: when_gate_passes` does not approve the PR either. A new commit gets a fresh LLM review, which can clear the block too. CodeRabbit is not asked again once it has reviewed: its change request carries to later commits until it posts a newer review or a maintainer comments `@coderabbitai approve`. Reviewers that report a severity (the `self` LLM reviewers) block on `min_severity`. CodeRabbit's result is not parsed for severity, but a CodeRabbit review in the `CHANGES_REQUESTED` state blocks too (`block_on: { change_requests: false }` turns that off); its other findings never block. `block_on` is independent of `escalate_on`.

```yaml
strategies:
  L2: { type: review, reviewers: [self], block_on: { min_severity: high } }
```

### One reviewer first, another for later pushes

`handoff` uses two reviewers one at a time, for example a subscription service for the first
review and an API-billed model after it
([ADR 0024](docs/adr/0024-handoff-between-two-reviewers.md)):

```yaml
strategies:
  L3:
    type: handoff
    reviewers: [coderabbit, claude-opus-high] # the first one, then who takes over
    wait_minutes: 15 # the default, at most 60
    block_on: { min_severity: high }
```

- The first reviewer must use `adapter: coderabbit`. With two reviewers it reviews the pull request once. While its review is of the current head, the second one does not run.
- The second reviewer reviews every later commit. It also stands in when the first is unavailable (for example rate limited), fails, or gives no review within `wait_minutes`. The first is then asked again on the next push, until it has reviewed once.
- A review of the head by either one satisfies the gate, at every level. If neither could review it, the gate is `action_required`.
- A change request of the first reviewer carries to later commits (`block_on`), as in the other strategies. One that arrives after the wait counts too, once a review event or a new run reads it.
- The pull request run stays alive while it waits, because later review events have no LLM credential. Set the workflow's `timeout-minutes` above the debounce, `wait_minutes` and one LLM review together: with a 180-second debounce and 15 minutes, use 30.
- In `mode: shadow` nothing is awaited.

To ask the first reviewer on every push, give it alone and name a `fallback`
([ADR 0035](docs/adr/0035-ask-the-first-reviewer-on-every-push.md)):

```yaml
strategies:
  L4:
    type: handoff
    reviewers: [coderabbit]
    fallback: claude-opus-medium
    wait_minutes: 15
```

- CodeRabbit is asked for each head, and only its review of that head counts. A review of an earlier commit, or an approval it posts because findings were addressed, does not. The fallback reviews the head when CodeRabbit is unavailable, fails or gives no review within `wait_minutes`, and that satisfies the gate at every level.
- A change request on an earlier commit still holds the gate (`block_on`) until CodeRabbit clears it or a maintainer answers it, also when the fallback reviewed the head.
- CodeRabbit must review later pushes: set `reviews.auto_review.auto_incremental_review: true` in its configuration. With `false` it skips them even when the label is added again, so every later push waits `wait_minutes` and goes to the fallback.
- With `trigger: label`, CodeRabbit then reviews each push of a labelled pull request by itself. At levels where one review is enough, the label is therefore removed once CodeRabbit has reviewed.
- Each push uses CodeRabbit's review allowance.

### Sampling a second reviewer

A cascade that rarely escalates never shows what its first reviewer misses. Add `sample` to a `review` or `cascade` strategy and a share of the pull requests at that level also get a second reviewer, so the two can be compared (`report` shows how often they agree):

```yaml
strategies:
  L3:
    type: cascade
    reviewers: [claude-opus-high, coderabbit]
    escalate_on: { min_severity: high }
    fallback: coderabbit
    sample: { reviewers: [coderabbit], rate: 0.3 }
```

- The choice is deterministic per pull request (repository, number and level), so every push to the same PR gets the same answer. `rate` is between 0 and 1; `reviewers` are reviewers from `reviewers:` (not `adapter: human`).
- A sampled PR gets an extra `sample` step per reviewer that is not already a primary reviewer. It starts at once, like a primary. The gate waits for it (`waiting for the sampled reviewer ...`), and the check run says the PR was sampled.
- The sample is optional: if it ends unavailable or failed, it is ignored. It never blocks the gate, starts a fallback or asks for a maintainer.
- A completed sample counts for `block_on` and for a `request_changes` verdict like any required review, so a `high` finding holds the gate until a maintainer approves.
- When the sample reviewer finds a `high` (or worse) problem and none of the first reviewers did, the decision is flagged `review-miss:candidate`.
- If the sample reviewer is also the cascade or fallback reviewer (as `coderabbit` above), it is started once per head: the cascade or fallback step follows the sample step instead of starting the reviewer again.
- In shadow mode a sample reviewer behaves like any other step (a service that costs quota is only observed).

### Withholding files from the model

Some content must never reach an LLM (for example clean-room specs and the code written from them). List globs, with the same semantics as rule paths, in `model_input.exclude`:

```yaml
model_input:
  exclude: ["docs/specs/sensors/**", "secret/**"]
```

A matching file (or a rename from or to one) stays in the changed-files list with its path and counts, marked as withheld, but its patch is never sent to triage or to the `self` reviewer. When something was withheld, triage cannot lower the level on its own judgment (the LLM-only downgrade class does not match; raising still works). If every changed file is withheld, the `self` reviewer makes no call and reports itself unavailable so a fallback can take over. The PR title and description are still sent, so authors must not paste withheld content into them. External reviewers such as CodeRabbit are outside this setting.

## Set up in a repository

New here? [docs/getting-started.md](docs/getting-started.md) is the short guide: start
with an API key secret, then move to OIDC when you run it for real.

### 1. Zero config: one workflow file

Call the reusable workflow. You write the triggers, the permissions you grant and one job;
the jobs, concurrency groups, fork guards and comment filters live in
[`review.yml`](.github/workflows/review.yml) and update with the version you pin. With no
policy file in the repository, a built-in policy runs in shadow mode: every PR gets a
`review:L0`–`review:L4` label and a neutral `review-gate` check explaining why. Nothing is
gated and no LLM is called.

```yaml
# .github/workflows/review-orchestrator.yml
on:
  pull_request_target:
    types: [opened, synchronize, reopened, ready_for_review, closed]
  pull_request_review:
    types: [submitted, dismissed]
  issue_comment:
    types: [created, edited]
  workflow_dispatch:
    inputs:
      pr-number:
        description: Pull request to re-evaluate
        required: true
jobs:
  review:
    # @v0 follows the latest v0.x.y; pin to a commit SHA for real use
    uses: shm11C3/review-orchestrator/.github/workflows/review.yml@v0
    permissions:
      contents: read
      pull-requests: write
      checks: write
      issues: write
      statuses: write
    secrets:
      ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
```

The workflow runs the action of the same commit you pinned (it checks out
review-orchestrator itself, never the pull request), so `@v0.8.0` runs v0.8.0 and a SHA
runs that SHA. It uses the `job.workflow_repository` and `job.workflow_sha` contexts, so
it needs GitHub.com; GitHub Enterprise Server does not have them yet. There, call the
action directly (below).

**Inputs** (all optional, passed with `with:`):

| Input                         | Default               | Meaning                                                                                                                                                                                                                                                                         |
| ----------------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `environment`                 | none                  | Environment of the run that may call an LLM with GitHub OIDC (Claude API federation, Amazon Bedrock). The federation rule or AWS role trusts only this environment; limit its deployment branches to the default branch. Needs `id-token: write` in the caller's `permissions`. |
| `policy-path`                 | `.review-policy.yaml` | Policy file, read from the base branch.                                                                                                                                                                                                                                         |
| `dry-run`                     | `false`               | Log the decision without writing to GitHub or calling paid reviewers.                                                                                                                                                                                                           |
| `builtin-policy-when-missing` | `true`                | Use the built-in policy when there is no policy file.                                                                                                                                                                                                                           |
| `check-claude-auth`           | `false`               | Verify the Claude credential instead of handling a PR. Pass `${{ inputs.check-claude-auth \|\| false }}` from your own `workflow_dispatch` input.                                                                                                                               |
| `aws-role-arn`, `aws-region`  | none                  | Assume this role through GitHub OIDC before the action, for Amazon Bedrock (needs `environment`). `AWS_ROLE_ARN` / `AWS_REGION` set as variables on the `environment` are used too; a repository-level `AWS_ROLE_ARN` alone does not make the workflow assume a role.           |
| `app-id`, `app-slug`          | none                  | Your own GitHub App to act as. Needs the secret `REVIEW_APP_PRIVATE_KEY`.                                                                                                                                                                                                       |
| `timeout-minutes`             | `15`                  | Timeout of each job.                                                                                                                                                                                                                                                            |

**What the caller grants.** `permissions` on the `review` job: at least `contents: read`,
`pull-requests: write`, `checks: write`, `issues: write` and `statuses: write`, plus
`id-token: write` with `environment`. A called workflow cannot raise them. Reviews and
comments run in a second job that declares exactly those five permissions, so it never gets an OIDC token, and it
has no environment and no LLM credential.

**Secrets and variables passed to the action.** Pass only the secrets your policy needs,
by name under `secrets:` (the example above passes `ANTHROPIC_API_KEY`; `init` writes the
right lines for your policy, and none for Claude through OIDC or Amazon Bedrock). The
workflow accepts the secrets `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `TRIAGE_API_KEY` and
`REVIEW_API_KEY`, all optional. `secrets: inherit` also works, but it hands the workflow
every secret of the repository, which is more than it needs. The variables
`ANTHROPIC_FEDERATION_RULE_ID`, `ANTHROPIC_ORGANIZATION_ID`, `ANTHROPIC_WORKSPACE_ID`,
`TRIAGE_BASE_URL`, `TRIAGE_MODEL`, `REVIEW_BASE_URL` and `REVIEW_MODEL` (the names `init`
generates) are read from the repository's (or the environment's) variables. A policy whose
`api_key_secret` is another name cannot be passed by a reusable workflow; use the action
directly.

**Using the action directly** still works for custom setups, such as other secret names,
GitHub Enterprise Server or extra steps: `uses: shm11C3/review-orchestrator@v0` with
`github-token: ${{ secrets.GITHUB_TOKEN }}` and the secrets as `env`. `init --workflow
standalone` writes that full two-job workflow.

**Acting as your own GitHub App.** With `app-id`, `app-slug` and the secret
`REVIEW_APP_PRIVATE_KEY`, both jobs act as your App instead of `github-actions[bot]`, with
the App's own API budget and no server to run. See
[docs/github-app-in-actions.md](docs/github-app-in-actions.md).

### 2. Generate a policy with `init`

In a checkout of the repository:

```bash
npx -y github:shm11C3/review-orchestrator init \
  --triage openai-compatible --self anthropic --maintainer <your-login>
```

`init` detects lockfiles, CodeRabbit and Dependabot/Renovate, writes
`.review-policy.yaml` and the caller workflow (both in shadow mode; `--workflow standalone` writes the full two-job workflow instead), never overwrites
without `--force`, and prints the secrets and variables to add. The policy has rules that
work in any repository (CI workflows, release and signing files, lockfiles, docs) and, with
an LLM chosen, triage on, so levels are meaningful before you write any rule of your own.
`init --suggest` drafts path rules from the last 50 merged PRs (read-only; it prints a
`rules:` block with the evidence, you paste what you want). Then commit both files.

### 3. Or let a coding agent do it

- Claude Code: copy [`skills/review-orchestrator-setup`](skills/review-orchestrator-setup)
  to `.claude/skills/` in your repository (or `~/.claude/skills/`) and ask Claude to set
  up review-orchestrator. It runs `init`, tailors the rules to your directories, validates
  them and dry-runs them on real PRs, then hands back the secrets to add.
- Other agents: paste the prompt in [docs/setup-prompt.md](docs/setup-prompt.md).

### Claude on Amazon Bedrock

`adapter: bedrock` calls Claude through your AWS account. In GitHub Actions the workflow
assumes an IAM role through GitHub OIDC, so no AWS key is stored in GitHub:
`init --self bedrock` writes the policy and the workflow. See
[docs/bedrock.md](docs/bedrock.md).

### Claude API through GitHub OIDC

`adapter: anthropic` can use Anthropic workload identity federation instead of an API key,
so no `ANTHROPIC_API_KEY` is stored in GitHub: `init --self anthropic --anthropic-auth oidc`
writes the policy and the workflow, and `setup-claude-oidc --repo <owner>/<repo>` creates the
GitHub environment and the Claude federation rule (dry run unless you add `--apply`). Setup
and verification steps are in [docs/anthropic-oidc.md](docs/anthropic-oidc.md); a complete example is in
[examples/claude-api-oidc](examples/claude-api-oidc).

The `reevaluate` job (on `pull_request_review` and `issue_comment`) has no Claude credential, so it only advances the decision the pull request run recorded for the head; it never decides on its own. An LLM review it would start waits instead of becoming unavailable, so no fallback runs in its place; the step's note says to push a commit or run the workflow for the pull request (`workflow_dispatch` with `pr-number`).

### Check a policy before committing it (read-only)

```bash
RO="npx -y github:shm11C3/review-orchestrator"
$RO validate --policy .review-policy.yaml
$RO explain --repo <owner>/<repo> --pr <n> --policy .review-policy.yaml --no-llm
$RO replay --repo <owner>/<repo> --limit 50 --no-llm --policy .review-policy.yaml --out replay.jsonl
$RO report --in replay.jsonl --policy .review-policy.yaml
```

`explain` and `replay` never write to GitHub and never trigger reviewers. They use
`GITHUB_TOKEN`, or `gh auth token` if it is unset.

`report` also prints a per-reviewer section from the recorded steps: runs and outcomes,
findings and the worst severity per run, `block_on` holds, `review-miss:candidate` counts
by level, and how often two reviewers that both completed on the same PR head agree. Use
it as evidence before moving to `enforce` or choosing a cheaper model for a level.

Reviews that use repository tools through the Anthropic API use automatic prompt caching
(`cache_control`), so each turn of the tool loop reads the earlier turns' prompt from the
cache. Single calls (triage, a review without tools) are not cached: a cache write costs
more than plain input and would never be read. Amazon Bedrock does
not send it: the installed SDK does not document the parameter there. Each triage and each
review records its token usage (calls, input, cache read, cache write, output) in the check
run and in the decision log, and `report` sums it per reviewer and level, with per-run
averages. It shows tokens only and estimates no price, because prices change.

`replay` also reads the reactions on the `self` reviewer's inline comments, and `report`
turns them into precision per reviewer and level. The convention, stated in the review
footer: react 👍 if a finding was useful, 👎 if it was wrong or noise. Only the PR author's
and collaborators' reactions count; bots are ignored. A finding is also "acted on" when its
thread is resolved or the commented line changed in a later commit. `report` prints findings
posted, useful, wrong, unlabelled, acted on and precision (useful / (useful + wrong), "–"
without labels). Findings in a review body cannot be labelled, and older `replay` files
without feedback still report.

`report` also prints an acceptance line per reviewer and level, from the replies to the same
findings: how many were answered, accepted, declined or unclear. Acceptance is not precision
and never changes it. A reply tells you what was done about a finding, not whether the finding
was right, and AI agents write many replies. Only the PR author's and collaborators' replies
count, and bots are ignored. The first two sentences are matched against fixed English and
Japanese phrases, such as "Fixed in <commit>", "Declined", 「修正しました」 or 「対応不要」.
Anything else is "unclear", so the rate is a range: unclear replies count as declined at the
low end and as accepted at the high end. "Commit confirmed" means the reply names a commit of
the pull request that changed the file after the finding. Reply text is never sent to a model
and is not written to the `replay` file.

### 4. Or run your own GitHub App

The Action cannot receive clicks on check-run buttons or re-evaluate fork PRs when reviews
arrive. For those, create your own GitHub App with `create-app` and run the server on
Docker, any Node host or Cloudflare Workers. You host it; nobody else does. With it, a
maintainer can approve a PR their own coding agent opened under their account by pressing
**Approve** on the `review-gate` check, and the App can approve the PR once every
requirement is met (`approval.bot`). See [docs/self-hosting.md](docs/self-hosting.md).

### Moving to enforce

In `mode: shadow` the check is always neutral and CodeRabbit keeps its own auto review;
the orchestrator only observes it. Switch to `mode: enforce`, disable CodeRabbit's auto
review, and make `review-gate` a required check once `report` supports it.

The gate is published twice: as the `review-gate` check run (with the decision log) and as
a commit status with the same context name, written together on every update. Require
`review-gate` in your branch rule or ruleset: a rule matches a required check by name, and
a check run made with the workflow token can land in a check suite the rule does not look
at (a cancelled run's, or another workflow's), so the merge box says `Required status
check "review-gate" is expected` although the check passed. A commit status belongs to no
suite, so the rule always sees it. The workflow needs `statuses: write` for this; without
it the run logs a warning and continues, and the check run is still written. A dry run
writes neither.

The check run's title and the commit status say why the gate is where it is, in one line
built from policy names, reviewer names and logins (never model output): `L4: Waiting for
coderabbit, then maintainer approval (rule release)`, `L1: Needs maintainer approval (rule
release-and-security)`, `L4: Needs maintainer approval (coderabbit requested changes)`,
`L3: claude requested changes`, `L4: Passed, approved by alice`. In shadow mode the status
starts with `Not enforced (shadow mode):`.

A gate that waits is shown as waiting, not as failed. While the required reviewers run,
the check run stays in progress and the commit status is `pending`. When the only thing
left is a maintainer's approval (`require_human`, a `block_on` hold, or a commit nobody
reviewed because the reviewers of a `review` or `handoff` strategy were unavailable), the check run also stays in progress and the commit status is `pending`, both
with the line above (`L1: Needs maintainer approval (rule release-and-security)`). A
required check that is pending still blocks the merge; the approval turns both into
`success`, so auto-merge goes ahead. The line tells this apart from `Reviewing`, which a
run leaves when it stops before it decides. What an approval does not clear stays a
failure: a reviewer's request for changes, an unavailable next reviewer of a `cascade`, a
fallback that does not satisfy the level, or a hold that a maintainer decides at merge
(`approval.human: [merge]`). The decision log keeps `action_required` either way, so
`report` and the `gate` output are unchanged. With the hosted App's Approve button, the
check run is completed as `action_required` instead, because GitHub shows a check run's
button only once it has completed; the commit status is still `pending`.

The comment that records a CodeRabbit request says why it was made: the strategy includes it, an
earlier reviewer's finding escalated a cascade, it stands in for a reviewer that could not
complete, it was picked by `sample`, or it audits a lowered level.

CodeRabbit is requested until it has reviewed the pull request once. From then on its latest
review, on whichever commit, is the result for every later commit, until it posts a newer one;
the check run says `review of abc1234, not requested again`. Replies in inline threads are not
reviews. Once a maintainer with write access comments `@coderabbitai approve` (the author too,
unless `approval.self` is `never`), that answers the reviews posted before it: a change request
no longer holds the gate and CodeRabbit is not asked again. A newer change request holds it
again. Posting the command re-evaluates the pull request, so a step already waiting completes
too. In shadow mode only the current commit's review counts.

So code pushed after a clean CodeRabbit review is not reviewed by CodeRabbit again unless a
maintainer comments `@coderabbitai review`. The LLM reviewers still review every commit; a
strategy that relies on CodeRabbit alone has no review of later commits.

Before each request the orchestrator leaves a short comment (no mention) for the commit; it
counts them to enforce `max_per_head` and to keep concurrent runs from requesting the same
review twice. With `trigger: comment` the `@coderabbitai review` comment follows it.

When a new commit arrives, the `review-gate` left open on earlier commits (a pending gate,
a gate waiting for a maintainer's approval, or the placeholder of a run the push cancelled)
is completed as `cancelled`, titled
`Superseded by <commit>`, with the commit status set to `error`. Gates that had finished are
left as they were.

On a public repository, GitHub blocks `pull_request_target`
[by default since 2026-12-02](https://github.blog/changelog/2026-11-02-pull_request_target-blocked-by-default-december-2/):
the run ends as "Startup failure" with no job, no label and no gate. Allow it for this workflow
only, in Settings > Actions > Policies: a new active policy that targets
`.github/workflows/review-orchestrator.yml`, with "Restrict events" allowing
`pull_request_target`, `pull_request_review`, `issue_comment` and `workflow_dispatch` (it is
an allowlist, so an event left out is blocked too). An active policy without that rule does not
lift the block. Private repositories are not affected. With admin rights, this creates it:

```bash
gh api -X POST repos/<owner>/<repo>/actions/policies --input - <<'EOF'
{
  "name": "allow-review-orchestrator",
  "enforcement": "active",
  "conditions": {
    "workflow_path": { "include": [".github/workflows/review-orchestrator.yml"], "exclude": [] }
  },
  "rules": [
    {
      "type": "restrict_action_events",
      "parameters": {
        "allowed_events": [
          "pull_request_target",
          "pull_request_review",
          "issue_comment",
          "workflow_dispatch"
        ]
      }
    }
  ]
}
EOF
```

The workflow uses `pull_request_target` so it works for forks. That is safe only because
nothing from the PR is checked out or executed. The policy is always read from the base
commit, so a PR cannot change the rules it is judged by.

A PR opened before a policy change therefore keeps being judged by the old policy, even
on a manual re-run. The `review-gate` table shows the base commit and policy hash used,
and when the default branch has a different policy it adds a note saying so. To apply the
newer policy, update or rebase the PR branch onto the default branch. (The note costs one
API call per run, and is skipped silently if that call fails.)

## Layout

| path           | what                                                                                  |
| -------------- | ------------------------------------------------------------------------------------- |
| `src/core`     | pure logic: levels, rules, level resolution, strategy and gate, decision log, report  |
| `src/policy`   | policy schema (valibot) and loading                                                   |
| `src/checkers` | deterministic evidence checkers                                                       |
| `src/triage`   | LLM triage prompt and parsing                                                         |
| `src/llm`      | provider-neutral JSON client: Claude API, Amazon Bedrock, OpenAI-compatible endpoints |
| `src/adapters` | reviewers: `self` (LLM review), `coderabbit`, human approval                          |
| `src/github`   | GitHub port (interface) and the Octokit implementation                                |
| `src/engine`   | decide → progress → publish                                                           |
| `src/setup`    | `init`: repository detection, starter policy and workflow, the built-in policy        |
| `src/server`   | self-hosted App server: webhooks, App auth, per-PR state and queue interface          |
| `src/apps`     | entry points: Action, CLI, Node server, Cloudflare Worker                             |

`src/core` has no I/O, so it can later run from a GitHub App or a Worker unchanged.

## Development

```bash
npm run check   # typecheck, oxlint, oxfmt --check, vitest
npm run build   # dist/action.js and dist/cli.js
```

`dist/action.js` and `dist/cli.js` are bundled with Rolldown and committed, so the action
and `npx github:` work without a build step. CI fails if they are out of date, so run
`npm run build` before committing source changes.

The bundles are deliberately not minified. The action runs with the repository's token
and API keys, so its committed code should stay readable and its diffs reviewable, and
stack traces in bug reports should mean something. Minifying would roughly halve the
size (gzip 534 KB → 311 KB for the action), which does not matter for an action.

## Status against the MVP spec

Implemented: M1–M4 of the spec (rules, check run and decision log, LLM triage with
raise-anytime semantics plus deterministic evidence-backed downgrades, the six checkers, downgrade classes
with shadow/sampled/trusted stages, deterministic audit sampling, miss candidates and
automatic demotion, `replay` / `collect` / `report` / `explain`), the `self`, `coderabbit`
and human adapters, `init` with a built-in zero-config policy, a setup skill, and 100
tests including prompt-injection cases.

Checked against a real repository (read-only, `--no-llm`): decisions for a CI change
(L4 + maintainer), a core-logic refactor and a docs-only PR come out as intended. On that
repository, 17 of the last 40 merged PRs carry CodeRabbit's rate-limit marker and 7 of
those got no CodeRabbit review at all. The adapter now detects that marker.

Not done yet:

- Never run as an actual Action or App on a repository, and no real LLM calls made yet. The App server was run locally (Node and `wrangler dev`) with signed test webhooks.
- CodeRabbit: whether a clean review (no findings) always produces a PR review, and how
  it responds to `@coderabbitai review` while auto review is disabled, are unverified.
- Re-evaluation for fork PRs on `pull_request_review` in the Action (read-only token); the self-hosted App does not have this limit.
- `collect` only sees the decision for each PR's latest head commit.
- Not published yet: `shm11C3/review-orchestrator` does not exist on GitHub, and there is no `v0` tag.

## License

[Apache License 2.0](LICENSE). Copyright 2026 shm11C3 and review-orchestrator contributors.
Contributions are accepted under the same license (section 5 of the license). The bundles
in `dist/` include third-party software listed with its licenses in
[dist/THIRD_PARTY_LICENSES.txt](dist/THIRD_PARTY_LICENSES.txt).

To report a vulnerability, see [SECURITY.md](SECURITY.md).
