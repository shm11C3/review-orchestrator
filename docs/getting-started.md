# Getting started

One path from nothing to a running, gated repository, in two stages. Stage 1 uses an API
key stored as a GitHub secret and takes a few minutes. Stage 2 replaces the key with
GitHub OIDC once you are running for real, so no long-lived credential is stored.

Both stages start in `shadow` mode: the action labels and explains every pull request, and
nothing is gated until you switch to `enforce`.

## Stage 1: try it with an API key secret

1. Add the action to a repository. In a checkout:

   ```bash
   npx -y github:shm11C3/review-orchestrator init --self anthropic --maintainer <your-login>
   ```

   `init` writes `.review-policy.yaml` and `.github/workflows/review-orchestrator.yml`
   (both in shadow mode), never overwrites without `--force`, and prints what to add next.
   Use `--triage anthropic` as well if you want the LLM triage step.

2. Add the key as a repository secret named `ANTHROPIC_API_KEY`:

   ```bash
   gh secret set ANTHROPIC_API_KEY
   ```

   (Settings > Secrets and variables > Actions > New repository secret does the same.)

3. Edit the path rules in `.review-policy.yaml` for your directories, check them, and
   commit both files:

   ```bash
   npx -y github:shm11C3/review-orchestrator validate --policy .review-policy.yaml
   npx -y github:shm11C3/review-orchestrator explain --repo <owner>/<repo> --pr <n> \
     --policy .review-policy.yaml --no-llm
   ```

4. On a public repository, allow `pull_request_target` for this workflow, or every run fails
   at startup with no job: GitHub blocks that event by default since 2026-12-02. In
   Settings > Actions > Policies, add an active policy that targets
   `.github/workflows/review-orchestrator.yml`, with "Restrict events" allowing
   `pull_request_target`, `pull_request_review`, `issue_comment` and `workflow_dispatch`. The
   README has a `gh api` command that creates it.

5. Open a pull request. It gets a `review:L0`-`review:L4` label and a neutral `review-gate`
   check that explains the decision.

The workflow calls `shm11C3/review-orchestrator/.github/workflows/review.yml@v0`, which
follows the latest `v0.x.y` release. For anything beyond a trial, pin it to a full commit
SHA and let Dependabot or Renovate update it; the SHA of a release is on its release page.
The reusable workflow runs the action code of the same commit.

```yaml
uses: shm11C3/review-orchestrator/.github/workflows/review.yml@<full commit SHA> # v0.8.0
```

## Stage 2: move to OIDC when you run it for real

An API key in a secret is long-lived and readable by anything that can run a workflow in
the repository. When the trial turns into daily use, switch to Anthropic workload identity
federation: the job exchanges a short-lived GitHub OIDC token for a short-lived Anthropic
access token, and nothing secret is stored in GitHub.

Follow [anthropic-oidc.md](anthropic-oidc.md). In short: create and restrict the GitHub
environment `review-orchestrator`, create the federation rule in the Claude Console,
re-run `init --self anthropic --anthropic-auth oidc` (or edit the policy and workflow as
the guide shows), and verify it from the real workflow with `check-claude-auth` before
deleting the `ANTHROPIC_API_KEY` secret.

Amazon Bedrock users can skip stage 1: see [bedrock.md](bedrock.md).

## Then decide on enforce

Keep `mode: shadow` while you collect evidence. `replay` and `report` show whether the
rules and the reviewers behave well on your past pull requests. When they do, switch to
`mode: enforce` and make `review-gate` a required check. See the README sections on
checking a policy before committing and on switching to enforce.

The gate is also published as a commit status named `review-gate`, written together with
the check run. Branch rules see it whichever check suite the check run lands in (a check
run made with the workflow token can land in a suite the rule does not look at, and the
merge box then says the required check "is expected"). The workflow therefore needs
`statuses: write`, which `review-orchestrator init` grants in the workflow it writes.
