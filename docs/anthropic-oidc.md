# Claude API through GitHub OIDC

```yaml
reviewers:
  self:
    adapter: anthropic
    model: claude-opus-5-5
    # no api_key_secret: the job gets a short-lived token through workload identity federation
```

`init --self anthropic --anthropic-auth oidc` (or `--triage anthropic`) writes this and the
workflow. A complete example is in [examples/claude-api-oidc](../examples/claude-api-oidc).
Nothing secret goes in GitHub: the job exchanges a GitHub OIDC token for a short-lived
Anthropic access token. Credentials are resolved first match wins: `ANTHROPIC_API_KEY`,
then workload identity federation.

Replace `<owner>`, `<repo>` and `<default-branch>` below with your own values.

## Quick path: `setup-claude-oidc`

Steps 1 to 3 can be done by one command, or by hand as written below. It prints what it
would do by default:

```bash
npx -y github:shm11C3/review-orchestrator setup-claude-oidc --repo <owner>/<repo>
```

Check the output (the environment, the exact subject, the claims, the CEL condition), then
add `--apply`. It needs two credentials:

- GitHub: `GITHUB_TOKEN`, or `gh auth login`, with admin rights on the repository.
- Anthropic: an OAuth access token with the `org:admin` scope in `ANTHROPIC_AUTH_TOKEN`,
  for example from `ant auth login --scope org:admin`. API keys and Admin API keys are not
  accepted for federation rules. The user needs the admin role. An individual Console
  account [must first set up an organization](https://platform.claude.com/docs/en/manage-claude/admin-api#availability);
  until then the command can stop with `403 Missing permissions`. Create the rule by hand
  instead (step 2) with the values the command prints.

With `--apply` it restricts the environment `review-orchestrator` to the default branch
(other deployment branch policies are removed), creates the federation rule through the
Admin API (reusing the GitHub issuer and a service account named after the repository when
they exist, and updating the rule when it exists), and sets `ANTHROPIC_FEDERATION_RULE_ID`
and `ANTHROPIC_ORGANIZATION_ID` in the environment. If the Claude side fails, the GitHub
part stays in place and the command prints the values to enter in the Console. Then go to
step 4. Options: `--environment`, `--branch` (default: the repository's default branch),
`--workspace <id>` (needed when the organization has more than one workspace),
`--no-workflow-ref` (omit the `workflow_ref` condition).

## 1. Create and restrict the GitHub environment first (by hand)

The job runs in the environment `review-orchestrator`, and the federation rule trusts
exactly that environment. **Create it before the first run**: a job that names an
environment that does not exist creates it silently, without any branch restriction.

Settings > Environments > New environment > `review-orchestrator`, then
"Deployment branches and tags" > "Selected branches and tags" > add the default branch.
Only the base-branch workflow can then get a token.

## 2. Create the federation rule in the Claude Console

An organization admin does this at platform.claude.com/keys/workload-identity: "Connect
workload", then "GitHub Actions". The wizard's guided fields build a `ref`-based subject
(branch, "allowed events"), which does not match this job. Open the advanced match options
and set the values below. **Do not click "regenerate from guided fields" afterwards: it
overwrites the subject.**

| Wizard field                | Value                                                                                                            |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Issuer                      | `https://token.actions.githubusercontent.com`                                                                    |
| Audience                    | leave blank (the default `https://api.anthropic.com`, which the Action requests)                                 |
| Subject pattern (advanced)  | exactly `repo:<owner>/<repo>:environment:review-orchestrator`, or the form with IDs below for a newer repository |
| Claim `repository_owner`    | `<owner>` (exact match)                                                                                          |
| Claim `repository`          | `<owner>/<repo>` (exact match)                                                                                   |
| Claim `repository_owner_id` | numeric ID of the owner (exact match)                                                                            |
| Claim `repository_id`       | numeric ID of the repository (exact match)                                                                       |
| CEL condition (optional)    | `claims.workflow_ref == "<owner>/<repo>/.github/workflows/review-orchestrator.yml@refs/heads/<default-branch>"`  |
| Workspace                   | select ONE workspace, not "all workspaces"                                                                       |
| Scope                       | `workspace:developer`                                                                                            |
| Token lifetime              | 10 minutes (the maximum is twice the remaining life of the GitHub token)                                         |

- The IDs protect against a renamed or deleted organization or user being registered again
  by someone else, which would otherwise satisfy the name-based claims. Get them with:
  `gh api repos/<owner>/<repo> --jq '.owner.id, .id'`
- The `workflow_ref` condition also pins the workflow file, so another workflow in the same
  environment cannot use the rule.
  With the reusable workflow, `workflow_ref` (and `sub`) still name your calling workflow
  file; the reusable file appears in `job_workflow_ref`, so the condition above is unchanged.
- Use a dedicated workspace with a spend limit for the reviews.
- Repositories created, renamed or transferred after 2026-07-15 use the subject
  `repo:<owner>@<owner-id>/<repo>@<repo-id>:environment:review-orchestrator` instead.
  `setup-claude-oidc` picks the right form. By hand, look at `sub_claim_prefix` in
  `gh api repos/<owner>/<repo>/actions/oidc/customization/sub`, or at the `sub` logged in
  step 4.
- A broad subject such as `repo:<owner>/*` also matches workflows that run for pull
  requests from forks. Trust the environment, as in [docs/bedrock.md](bedrock.md).

## 3. Set the environment variables

In the environment `review-orchestrator` (not the repository), add these variables. They
are IDs, not secrets: `ANTHROPIC_FEDERATION_RULE_ID` and `ANTHROPIC_ORGANIZATION_ID` from
the rule's page. `ANTHROPIC_WORKSPACE_ID` is needed only if the rule covers several
workspaces; with one workspace selected, leave it unset.

## 4. Verify from the real workflow file

Commit the workflow to the default branch, then run:

```bash
gh workflow run review-orchestrator.yml -f check-claude-auth=true
gh run watch   # or open the run in the Actions tab
```

With `check-claude-auth`, the Action handles no pull request. It gets the GitHub OIDC
token, logs its non-secret claims (`sub`, `aud`, `environment`, `workflow_ref`, `ref`,
`event_name`, `repository`, `repository_id`, `repository_owner`, `repository_owner_id`; never
the token), and calls the token-counting endpoint with the same credential logic as a
review. Token counting creates no message and is not billed. The default model is
`claude-haiku-5-5`; set `ANTHROPIC_CHECK_MODEL` in the step's `env` to use another. On
success the log says `Claude auth OK`; on failure the step fails with the error and a list
of common causes. Compare the logged claims with the rule when it fails.

Because it runs from the workflow file in the environment, it also satisfies a
`workflow_ref` condition, which the Console's own test step cannot (see below).

## 5. Remove the old API key

If the workflow still passes `ANTHROPIC_API_KEY`, it outranks federation. Delete that
secret and its line in the workflow.

## Things to know

- **Review events never get a token.** They run from the pull request's merge ref, so the
  workflow handles them in a separate job without the environment, so no token that the
  federation rule trusts is issued there. That job only advances the decision the pull
  request run recorded; an LLM step it would start waits for a push or a manual run.
- **How the token gets to the SDK.** The Action requests the OIDC token (about five minutes
  of validity), writes it to a file under `RUNNER_TEMP` (mode 0600), and sets
  `ANTHROPIC_IDENTITY_TOKEN_FILE` to it; it does not set `ANTHROPIC_IDENTITY_TOKEN`. The
  SDK re-reads that file on every token exchange, and the Action replaces its content with
  a new token when less than 60 seconds of the old one are left, so a run longer than five
  minutes keeps working. The token is masked and never logged; the file is removed when the
  run ends. If the job has no `id-token: write`, the Action logs a warning and continues. A
  failed refresh logs a warning (without the token) and is retried every 15 seconds.
- **Self-hosted server.** It reads the same variables. A token given by value
  (`ANTHROPIC_IDENTITY_TOKEN`) works only where the environment is `process.env`; elsewhere,
  such as Cloudflare Workers, use `ANTHROPIC_IDENTITY_TOKEN_FILE` or an API key.

## Troubleshooting

- **The run ends as "Startup failure" with no job, on pull requests only.** GitHub blocks
  `pull_request_target` in public repositories by default; allow it as described in the
  README, "The workflow uses `pull_request_target`".
- **The Console's test step (or its sample workflow) fails.** By design: it runs without
  the environment and from another workflow file, so a rule that requires the environment
  `review-orchestrator` (and a `workflow_ref`) rejects it. Verify with step 4 instead.
- **`authentication_error` from the token exchange, with no reason.** The rule did not
  match; Anthropic does not say which condition. Check against the logged claims:
  - `sub` differs from the subject pattern (guided fields were regenerated, the subject has a
    ref instead of the environment, or a typo in owner or repository);
  - `environment` is missing or different: the job does not run in `review-orchestrator`;
  - `workflow_ref` differs from the CEL condition (other file name or ref, for example a
    run from a branch other than the default);
  - `repository_id` or `repository_owner_id` differ from the numeric claims;
  - the rule's workspace is not the one requested, or `ANTHROPIC_WORKSPACE_ID` is wrong;
  - `ANTHROPIC_FEDERATION_RULE_ID` or `ANTHROPIC_ORGANIZATION_ID` is unset or points to
    another rule.
- **The log says `no Claude credential` or no claims are logged.** The variables are not set
  in the environment, the step's `env` does not pass them, or the job lacks
  `permissions: id-token: write`.
- **The environment has no branch restriction.** It was created automatically by a first run.
  Add the deployment branch rule now (step 1) and review earlier runs.
- **Repositories that require pinned actions reject `actions/github-script@v8`.** Pin
  actions to a commit SHA, including this one. The Action needs no github-script step.
