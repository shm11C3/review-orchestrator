# Setup prompt for coding agents

For agents that do not load Claude Code skills, paste the prompt below into the agent,
running in a checkout of the repository to set up. It follows the same steps as
[skills/review-orchestrator-setup](../skills/review-orchestrator-setup/SKILL.md).

---

```text
Set up review-orchestrator in this repository. It routes each pull request to the right
reviewers by review level (L0 trivial … L4 critical) and posts a `review-gate` check.

The CLI is: npx -y github:shm11C3/review-orchestrator

1. Ask me which LLM should run triage on every PR and which should do the cheap "self"
   review (each: none, anthropic, bedrock, or openai-compatible; for anthropic without a stored API key
   add `--anthropic-auth oidc`, see docs/anthropic-oidc.md; `setup-claude-oidc --repo <owner>/<repo>` prints the
   GitHub environment and Claude rule it would create, and I run it with `--apply` myself; verify it afterwards with
   `gh workflow run review-orchestrator.yml -f check-claude-auth=true`), and which GitHub logins must
   approve critical changes. Do not ask about anything you can detect from the files.
2. Run: <cli> init --triage <choice> --self <choice> --maintainer <login>
3. Run `<cli> init --suggest` (read-only; it prints a draft `rules:` block with evidence and
   writes nothing), look at the top-level directories and edit `rules:` in .review-policy.yaml so the
   levels match where review matters:
   L0 docs; L1 UI/styles; L2 ordinary code (default); L3 core logic, persistence,
   migrations, concurrency (floor L2 or L3); L4 auth, permissions, release, CI,
   infrastructure (floor L4, require_human: true).
   Per file the strictest rule wins; files matching no rule get default_level.
   Keep the ci-and-release, release-and-signing and policy-self rules at L4.
4. Run: <cli> validate --policy .review-policy.yaml
5. Dry-run on a few real pull requests (read-only, no LLM calls) and show me the levels:
   <cli> explain --repo <owner>/<repo> --pr <n> --policy .review-policy.yaml --no-llm
   Adjust the rules until docs, core and CI changes land where I expect.
6. Stop there. Tell me which repository secrets and variables to add (init printed
   them), to pin the action in the workflow to a commit SHA, and to commit both files.

Constraints: keep `mode: shadow`; do not add secrets, change settings, or push; never
add a checkout of the PR head to the workflow; do not lower a floor, remove
require_human, or move any downgrade class beyond `stage: shadow`.
```
