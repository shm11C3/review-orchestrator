# Running the models on a machine of your own

With `via: queue`, triage and LLM reviews run on your own machine: with Claude Code signed in to
your Claude plan, or with a local model behind an OpenAI-compatible server. The run in GitHub
Actions puts a job in an SQS queue, waits while your worker is on, and posts the result. The
worker only connects outwards. [ADR 0032](adr/0032-reviews-on-a-worker-through-a-queue.md) has the
reasons.

| Where          | What it holds                                                         |
| -------------- | --------------------------------------------------------------------- |
| GitHub Actions | The GitHub App key or token; a short-lived AWS role from OIDC         |
| Your machine   | AWS keys for this queue only; a read-only GitHub token; your models   |
| AWS            | The queue, and a table with the jobs and results (deleted in 30 days) |

Your Claude plan is for your own work, and the machine is yours, so `via: queue` requires
[`model_use`](adr/0031-models-only-for-listed-authors.md) with any model: other people's pull requests wait for a
maintainer instead. That setting only decides who is asked for. The code itself cannot start Claude
Code for a pull request unless GitHub confirms that the owner of `GITHUB_TOKEN` opened it and that
every commit is by that person or by Claude Code
([ADR 0033](adr/0033-claude-code-requires-proof-of-own-work.md)). For a local model, `model_use`
alone decides.

## 1. Create the queue

You need Node.js 22 or later and AWS credentials that may create the stack.

```bash
cd infra/aws
npm ci
npx cdk bootstrap # once per account and region
npx cdk deploy -c subjects=repo:<owner>/<repo>:environment:review-orchestrator
```

- `subjects` names the repository and the environment that its workflow runs in
  (comma-separated for more than one). Repositories created after 2026-07-15 use
  `repo:<owner>@<owner-id>/<repo>@<repo-id>:environment:<name>`.
- An account can have only one OIDC provider for GitHub. If yours has one, add
  `-c oidcProviderArn=arn:aws:iam::<account>:oidc-provider/token.actions.githubusercontent.com`.

The outputs are used below. To create the worker's key:

```bash
aws iam create-access-key --user-name <WorkerUserName>
```

## 2. Configure the repository

Set these variables. The first two must be **repository** variables, because the job that handles
reviews and comments has no environment; the others go on the environment.

| Variable             | Value                                 |
| -------------------- | ------------------------------------- |
| `REVIEW_QUEUE_URL`   | `QueueUrl`                            |
| `REVIEW_QUEUE_TABLE` | `TableName`                           |
| `AWS_ROLE_ARN`       | `ActionsRoleArn` (environment)        |
| `AWS_REGION`         | The region of the stack (environment) |

In the workflow that calls `review.yml`, add a schedule and allow time to wait:

```yaml
on:
  # ... the existing events
  schedule:
    - cron: "*/15 * * * *" # collects results that came after the run had ended
jobs:
  review:
    uses: shm11C3/review-orchestrator/.github/workflows/review.yml@<version>
    permissions: { ..., id-token: write }
    with:
      environment: review-orchestrator
      timeout-minutes: 60 # see below
```

The time must cover every wait of one run: `wait_minutes` for the triage, the wait of a handoff (15
minutes by default), and `wait_minutes` again for the review. The AWS credentials of a run last an
hour, so do not go above 60; with the values here the waits take at most 45 minutes. A result that
comes later is collected by the schedule.

And in `.review-policy.yaml`:

```yaml
queue:
  adapter: sqs
  region: ap-northeast-1
  queue_url: ${REVIEW_QUEUE_URL}
  table: ${REVIEW_QUEUE_TABLE}
  wait_minutes: 15
model_use:
  authors: [your-login]
  commit_authors: [claude]
triage:
  adapter: claude-code
  model: claude-sonnet-5-6
  via: queue
reviewers:
  claude:
    adapter: claude-code
    model: claude-opus-5-6
    effort: high
    via: queue
```

Start the worker before you merge this, or every pull request waits for a maintainer.

## 3. Start the worker

On the machine with the models, install Node.js 22 or later, and [Claude
Code](https://code.claude.com/docs/en/setup) if the policy uses it. Start `claude` once and sign in.
For a personal plan, also open Settings > Usage on claude.ai and check that
[usage credits](https://support.claude.com/en/articles/12429409) are off. When they are on, Claude Code goes on after the plan's limit and
bills you at API prices. The worker removes API keys from Claude Code's environment, but it cannot
see or change this setting.

Clone this repository at the version the workflow uses, and write `worker.env` next to it:

```ini
REVIEW_QUEUE_URL=https://sqs.<region>.amazonaws.com/<account>/<name>
REVIEW_QUEUE_TABLE=<TableName>
AWS_REGION=<region>
AWS_ACCESS_KEY_ID=...
AWS_SECRET_ACCESS_KEY=...
GITHUB_TOKEN=github_pat_...
```

`GITHUB_TOKEN` must belong to the person who is signed in to Claude Code: it says whose pull
requests the plan may work on. Make it a fine-grained token that can only read: "Public repositories" for a public
repository, or that repository with read access to contents, issues and pull requests. Add the
variables that the policy refers to, such as the address of a local model. Keep the file out of
git, and readable only by you.

```bash
node --env-file=worker.env dist/cli.js worker --repo <owner>/<repo>
```

On Windows, this starts it when you sign in (PowerShell, in the clone):

```powershell
$action = New-ScheduledTaskAction -Execute "node.exe" -WorkingDirectory $PWD `
  -Argument "--env-file=worker.env dist/cli.js worker --repo <owner>/<repo>"
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit 0 -RestartCount 3 `
  -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask review-worker -Action $action -Settings $settings `
  -Trigger (New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME)
```

If `claude` is not found, set `CLAUDE_CODE_COMMAND` in `worker.env` to the full path of
`claude.exe`. The `claude.cmd` of an npm installation cannot be started this way.

The worker does one job at a time. Ctrl+C stops it after the job in progress.

### With a local model

Any server that speaks the OpenAI chat completions format works. Give it a context of at least
64,000 tokens for one request, and a model that can call tools. With
[llama.cpp](https://github.com/ggml-org/llama.cpp):

```bash
llama-server -m <model>.gguf --jinja -c 65536 -np 1 --port 8080
```

Ollama starts with a much smaller context on most graphics cards and silently drops what does not
fit; set `OLLAMA_CONTEXT_LENGTH=65536` before it starts. In the policy:

```yaml
reviewers:
  local:
    adapter: openai-compatible
    base_url: http://127.0.0.1:8080/v1
    model: <the name the server uses>
    tool_calls: true
    context_tokens: 65536 # what the server was started with
    timeout_seconds: 1800 # for one answer
    max_patch_chars: 120000
    context: { inline_patch_chars: 60000 } # the rest is read with a tool
    via: queue
```

A pull request that does not fit is reviewed as far as it was read, and then waits for a maintainer.
Compare models on past commits first: [eval/README.md](../eval/README.md).

## What happens when

| Situation                             | Result                                                                                                                                            |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| The machine is off                    | Runs do not wait. The gate asks for a maintainer until the machine is back and a scheduled run has posted the review                              |
| The plan's limit is used up           | The job goes back, and the worker tries again every 15 minutes. An API key is never used instead; usage credits are, unless they are off (step 3) |
| Claude Code is signed out             | The same; the worker's log and the table say why                                                                                                  |
| The local model server is not running | The same                                                                                                                                          |
| A job fails three times               | The reviewer counts as unavailable, so a fallback or a maintainer takes over                                                                      |
| A new commit arrives                  | The worker rejects jobs for the old one; a review already running is not posted                                                                   |
| Someone else's pull request           | No job is made. The worker proves whose it is before it starts Claude Code                                                                        |

SQS keeps a job for 14 days. Jobs that made the worker stop six times go to the `DeadJobs` queue.

## Changing it for yourself

Models, effort and limits are in the policy. For anything else, such as pausing while a game is
running, change `src/queue/worker.ts` in a fork; the jobs and results (`src/queue/job.ts`) are the
part that must stay the same on both sides. Update the worker together with the version that the
workflow uses.

To remove everything, delete the worker's access keys and run `npx cdk destroy`.
