# Claude on Amazon Bedrock

```yaml
reviewers:
  self:
    adapter: bedrock
    model: anthropic.claude-opus-5-5
    # region: us-east-1   # optional; defaults to AWS_REGION
```

`init --self bedrock` (or `--triage bedrock`) writes this and the workflow. Credentials come
from the environment, first match wins: `AWS_BEARER_TOKEN_BEDROCK` (a Bedrock API key),
`AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` / `AWS_SESSION_TOKEN`, then the default AWS
credential chain. Nothing secret goes in the policy.

In GitHub Actions, set up OIDC as in GitHub's
[Configuring OpenID Connect in Amazon Web Services](https://docs.github.com/en/actions/how-tos/secure-your-work/security-harden-deployments/oidc-in-aws).
Three things differ from the usual setup:

- **Trust the environment, not the event.** The generated job runs in the environment
  `review-orchestrator`, whose subject GitHub documents for any trigger:
  `repo:<owner>/<repo>:environment:review-orchestrator` (repositories created after
  2026-07-15 use `repo:<owner>@<owner-id>/<repo>@<repo-id>:environment:review-orchestrator`).
  The subject for `pull_request_target` is not documented. Limit the environment's
  deployment branches to the default branch, and put `AWS_ROLE_ARN` and `AWS_REGION` in it.
- **Review events never get the role.** They run from the pull request's merge ref, so the
  workflow handles them in a separate job without the environment, so no token that the
  role trusts is issued there.
- **Permissions are `bedrock-mantle:*`, not `bedrock:InvokeModel`.** The client calls the
  Messages API on `bedrock-mantle.{region}.api.aws`. Attach `AmazonBedrockMantleInferenceAccess`
  or allow `bedrock-mantle:CreateInference` (see AWS's
  [inference endpoints](https://docs.aws.amazon.com/bedrock/latest/userguide/endpoints.html)
  guide), and enable the model in the Bedrock console.

The self-hosted server reads the same variables; on Cloudflare Workers, where the default
credential chain is unavailable, use `AWS_BEARER_TOKEN_BEDROCK` or access keys.
