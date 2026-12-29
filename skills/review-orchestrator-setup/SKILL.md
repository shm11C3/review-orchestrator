---
name: review-orchestrator-setup
description: Sets up review-orchestrator in a repository - writes a starter .review-policy.yaml and workflow with `init`, tailors the path rules to the repository's risk levels L0-L4, validates them, and dry-runs them on real pull requests before anything is enforced. Use when the user wants to add review-orchestrator, risk-based review routing, or a review-gate check to a repository, or asks to tune its .review-policy.yaml.
---

# Set up review-orchestrator

Work in the user's repository checkout. Nothing here is gated until the user switches
the policy to `mode: enforce`, so start in shadow mode and say so.

`RO` below means the CLI: `npx -y github:shm11C3/review-orchestrator`.

## Workflow

1. **Ask only what you cannot detect.** These answers decide the files:
   - which LLM runs triage on every PR: `none`, `anthropic`, `bedrock` (Claude on Amazon
     Bedrock through GitHub OIDC, see docs/bedrock.md), or `openai-compatible`
     (Cloudflare Workers AI, OpenAI, a local server);
     For `anthropic` without a stored API key, add `--anthropic-auth oidc` (GitHub OIDC
     federation, see docs/anthropic-oidc.md; after the user has created the rule, they verify it
     with `gh workflow run review-orchestrator.yml -f check-claude-auth=true`);
   - which LLM does the cheap `self` review: same choices;
   - GitHub logins whose approval is required for critical (L4) changes.

   Do not ask about CodeRabbit, lockfiles or Dependabot/Renovate; `init` detects them.

2. **Generate the starter files:**
   ```bash
   RO init --triage <choice> --self <choice> --maintainer <login>
   # add --anthropic-auth oidc to use Claude without an API key secret
   ```
   It never overwrites existing files without `--force`.
3. **Tailor the rules.** The starter already covers CI, release and signing files,
   lockfiles and docs, and triage is on when an LLM was chosen. Run `RO init --suggest`
   (read-only, prints a draft `rules:` block with the PR count per directory as evidence),
   list the top-level directories and read enough to see where risk lives, then edit
   `rules:` in `.review-policy.yaml`. Use the level guide in
   [REFERENCE.md](REFERENCE.md). Keep `ci-and-release`, `release-and-signing` and `policy-self` at L4.
4. **Validate:** `RO validate --policy .review-policy.yaml`
5. **Dry-run on real pull requests** (read-only, no LLM cost):
   ```bash
   RO explain --repo <owner>/<repo> --pr <n> --policy .review-policy.yaml --no-llm
   RO replay --repo <owner>/<repo> --limit 30 --no-llm --policy .review-policy.yaml --out replay.jsonl
   RO report --in replay.jsonl --policy .review-policy.yaml
   ```
   Pick a few PRs the user knows well (a docs fix, a core change, a CI change) and check
   the levels look right. If not, adjust the rules and repeat.
6. **Hand over.** Tell the user, without doing it for them:
   - the repository secrets and variables `init` printed;
   - for `--anthropic-auth oidc`: to run `setup-claude-oidc --repo <owner>/<repo>` (you may run
     it without `--apply` to show the dry-run plan; `--apply` changes GitHub and Anthropic
     settings and is theirs to run), or to create the `review-orchestrator` environment first and
     then the Console rule by hand (docs/anthropic-oidc.md), then run the `check-claude-auth`
     workflow to verify it;
   - on a public repository: to allow `pull_request_target` for this workflow file in
     Settings > Actions > Policies ("Restrict events", with `pull_request_review`,
     `issue_comment` and `workflow_dispatch`); GitHub blocks it by default since 2026-12-02 and
     the run fails at startup with no job;
   - to replace the action reference in the workflow with a pinned commit SHA;
   - to commit both files to the default branch (the policy is read from the base
     branch, so it applies to PRs opened after the merge).

## Rules for the agent

- Do not add secrets, change repository settings, or push. The user does those.
- Do not add a checkout of the PR head to the workflow; it runs on
  `pull_request_target` and is safe only because it never executes PR code.
- Do not lower a `floor` or remove `require_human` without the user asking.
- Do not move a downgrade class beyond `stage: shadow`; promotion is the user's call,
  based on `RO report`.

## Done when

- `RO validate` passes and the dry-run levels match the user's expectations.
- The user has the list of secrets/variables and knows the next step is to commit.
