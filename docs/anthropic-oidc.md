# Claude API through GitHub OIDC

```yaml
reviewers:
  self:
    adapter: anthropic
    model: claude-opus-5-5
    # no api_key_secret: the job gets a short-lived token through workload identity federation
```

`init --self anthropic --anthropic-auth oidc` (or `--triage anthropic`) writes this and the
workflow. Nothing secret goes in GitHub: the job exchanges a GitHub OIDC token for a
short-lived Anthropic access token. Credentials are resolved first match wins:
`ANTHROPIC_API_KEY`, then workload identity federation. **Remove the old
`ANTHROPIC_API_KEY` secret from the workflow**, or it keeps outranking federation.

## Setup

1. In the Claude Console, open Workload identity (platform.claude.com/keys/workload-identity),
   choose "Connect workload", then "GitHub Actions". An organization admin does this.
   - Issuer: `https://token.actions.githubusercontent.com`
   - Audience: `https://api.anthropic.com` (the Action requests exactly this)
   - `subject_prefix`: `repo:<owner>/<repo>:environment:review-orchestrator`.
     Repositories created after 2026-07-15 use
     `repo:<owner>@<owner-id>/<repo>@<repo-id>:environment:review-orchestrator`.
   - Scope: `workspace:developer`.
2. Create the GitHub environment `review-orchestrator` and limit its deployment branches to
   the default branch. Put these environment variables in it (they are IDs, not secrets):
   `ANTHROPIC_FEDERATION_RULE_ID` and `ANTHROPIC_ORGANIZATION_ID`, plus
   `ANTHROPIC_WORKSPACE_ID` if the rule covers several workspaces.

## Things to know

- **Trust the environment, not the repository.** A broad prefix such as `repo:<owner>/*`
  also matches workflows that run for pull requests from forks. Use the environment subject,
  as in [docs/bedrock.md](bedrock.md).
- **Review events never get a token.** They run from the pull request's merge ref, so the
  generated workflow handles them in a separate job without `id-token: write`. Reviewers
  that use the Claude API are unavailable there and the policy's `fallback` applies.
  The decision recorded earlier is reused, so triage does not run again.
- **How the token gets to the SDK.** The Action requests the OIDC token (about five minutes
  of validity) and sets it in memory as `ANTHROPIC_IDENTITY_TOKEN`; the SDK exchanges it on
  first use. If the job has no `id-token: write`, the Action logs a warning and continues.
- **Self-hosted server.** It reads the same variables. A token given by value
  (`ANTHROPIC_IDENTITY_TOKEN`) works only where the environment is `process.env`; elsewhere,
  such as Cloudflare Workers, use `ANTHROPIC_IDENTITY_TOKEN_FILE` or an API key.
