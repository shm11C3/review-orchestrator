# Choosing levels for path rules

| level | meaning                                 | typical paths                                                        |
| ----- | --------------------------------------- | -------------------------------------------------------------------- |
| L0    | trivial; CI alone is enough             | docs, translations, comments-only areas                              |
| L1    | low; a quick automated review is enough | UI components, styles, examples                                      |
| L2    | medium; ordinary logic (the default)    | most application code, dependency manifests                          |
| L3    | high; mistakes are costly or subtle     | core domain logic, concurrency, persistence, migrations, public APIs |
| L4    | critical; a human must approve          | auth, permissions, crypto, signing, release, CI/CD, infrastructure   |

How a policy is evaluated:

- For each file, the strictest matching rule wins; a file matching no rule gets
  `default_level`. The PR's level is the highest over its files.
- `floor` is a hard lower bound: nothing, including downgrade classes, goes below it.
  Give L3/L4 areas a floor (L3 core → `floor: L2`; L4 → `floor: L4`).
- `require_human: true` needs approval from a maintainer listed under a `human` reviewer.
- `block_on: { min_severity: high }` on a `review`/`cascade` strategy holds the gate
  (`action_required`) when a reviewer that reports severity (an LLM `self` reviewer; not
  CodeRabbit) finds something at or above the threshold, or when a CodeRabbit review
  requests changes (`change_requests`, default true), until a maintainer approves.
  It needs a `human` reviewer. It does not change `escalate_on`.
- `handoff` runs two reviewers one at a time: `reviewers: [first, second]`. The first reviews
  the PR once; the second reviews later commits and stands in when the first is unavailable or
  silent for `wait_minutes` (default 15). Raise the workflow's `timeout-minutes` above it.
- The `self` reviewer returns a verdict (`approve` / `request_changes`, anything else counts
  as `request_changes`). Once the required reviews are done, any completed step that
  requested changes holds the gate (`action_required`; in a cascade every completed step
  counts). Reviewers without a verdict (CodeRabbit) are not held by it. A maintainer's
  approval does not clear it; a new commit gets a fresh review.
- `approval.human: [merge]` makes merging the maintainer's approval: the gate never waits for
  one (`require_human` and `block_on` holds are recorded as `humanAtMerge`, no `human`
  reviewer needed), and the bot does not approve those decisions unless
  `approval.bot_approves_require_human: true`. Policy and prompt changes are
  bot-approved only with `approval.bot_approves_policy_changes: true`, after a maintainer
  approved the current commit (ADR 0018). The workflow's `pull_request_target` types must include `closed` so the merge
  is recorded in the decision log. ADR 0016.
- A renamed file is matched on both its old and new path.

Patterns are globs (`**` crosses directories). A pattern without `/` matches the file
name anywhere (`Cargo.lock` matches `crates/x/Cargo.lock`).

## Example

```yaml
rules:
  - name: docs
    paths: ["**/*.md", "docs/**"]
    level: L0
  - name: web-ui
    paths: ["apps/web/src/components/**", "apps/web/**/*.css"]
    level: L1
  - name: api-core
    paths: ["apps/api/src/**"]
    level: L3
    floor: L2
  - name: database
    paths: ["packages/db/migrations/**"]
    level: L3
    floor: L3
  - name: security-and-release
    paths: [".github/workflows/**", "packages/auth/**", "infra/**"]
    level: L4
    floor: L4
    require_human: true
```

## Signs a rule needs work

- Many PRs land on L2 only because no rule matched (`Matched rules: none` in `explain`):
  add rules for the main directories.
- Docs-only PRs come out above L0: a docs path is also matched by a stricter rule.
- A sensitive area comes out below L3: add a rule with a `floor`.

## Withholding files from the model (optional)

If some paths must never be sent to an LLM (clean-room specs, secrets), list globs in
`model_input.exclude`. Patches of matching files are replaced by a placeholder in triage and
the `self` reviewer, and triage can then no longer lower the level on its own judgment. The
PR title and description are still sent. External reviewers (CodeRabbit) are not covered.

```yaml
model_input:
  exclude: ["docs/specs/sensors/**"]
```

## Tuning the triage model (optional)

If the user has repository-specific risk knowledge ("billing is always high risk",
"snapshot updates are trivial"), put it in `triage.prompt` rather than in more rules:
`levels` replaces the description of a level, `instructions` adds guidance, and
`instructions_path` points to a longer file read from the base branch. Guidance changes
the model's judgment only; it never makes a downgrade apply.

An LLM reviewer takes the same `prompt.instructions` / `prompt.instructions_path` and
`context.full_files: true` (changed files after the change, within `max_patch_chars`).
`require_human_above: { changed_lines: N, exclude: [...] }` (top level) asks a maintainer to
approve changes above a size; take N from the sizes of past pull requests.
`context.inline_patch_chars` puts less of a large diff in the message; a Claude reviewer reads the
rest with a tool.
`context.guidelines: {}` also sends the `AGENTS.md` files that apply to the changed files (and
other rule files listed under `files`), and `passes: two_stage` lists suspected problems before
verifying them, at about twice the cost. `context.intent: true` sends the commit messages and the
issues the description links, and checks the change against them. `context.rereview: changed_files`
sends later reviews only the diff of files that changed since the last one. All are off by default.
