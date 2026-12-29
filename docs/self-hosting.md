# Self-hosting the GitHub App

The GitHub Action covers most needs. Run your own GitHub App server when you also want:

- the **Approve button** on the `review-gate` check, so a maintainer can approve a pull
  request their own coding agent opened under their account (GitHub does not let the
  author approve their own pull request);
- re-evaluation of pull requests **from forks** when reviews arrive;
- approvals posted by your App instead of `github-actions[bot]`, without the repository
  setting that lets every workflow approve pull requests.

If you only want a larger API budget or your App's name on the reviews, you do not need a
server: see [github-app-in-actions.md](github-app-in-actions.md).

You create the App yourself and run the server wherever you like. Nobody else hosts it,
and your code, tokens and API keys stay with you. Design: spec §17–§18.

## 1. Pick where the server runs

| Runtime                   | How                                                            |
| ------------------------- | -------------------------------------------------------------- |
| Any host that runs Docker | `docker build -t review-orchestrator .` then run the image     |
| Any host that runs Node   | `node dist/server.js` (the bundle has no runtime dependencies) |
| Cloudflare Workers        | `npx wrangler deploy` with this repository's `wrangler.jsonc`  |

You need its public URL before creating the App. The webhook path is `/webhook` and the
health check is `/healthz`.

The Node server keeps per-PR state in memory and is meant to run as a single process. If
it restarts, a pending debounce or an unprocessed button click is lost; the next event on
that pull request re-evaluates it. On Cloudflare, state lives in a Durable Object per PR.

## 2. Create your GitHub App

```bash
npx -y github:shm11C3/review-orchestrator create-app \
  --webhook-url https://<your-host>/webhook [--org <org>] [--name <name>]
```

This opens a page on `127.0.0.1` that sends GitHub a manifest with exactly the permissions
and events the server needs (Checks, Pull requests and Issues write; Contents read;
events `pull_request`, `pull_request_review`, `check_run`, `issue_comment`). After you
confirm on GitHub, the credentials are saved to `.env.review-orchestrator` (mode 600). The
private key is converted to PKCS#8 so that it works on every runtime. Keep the file out of
git.

To create the App by hand instead, print the manifest with `app-manifest --webhook-url …`.

Then install the App on the repositories it should act on, and set `ALLOWED_REPOS` in the
file (comma separated `owner/repo`). The server ignores every other repository.

## 3. Configure the server

| Variable                 | Secret | Value                                                 |
| ------------------------ | ------ | ----------------------------------------------------- |
| `GITHUB_APP_ID`          | no     | from `create-app`                                     |
| `GITHUB_APP_SLUG`        | no     | from `create-app`; the server acts as `<slug>[bot]`   |
| `GITHUB_APP_PRIVATE_KEY` | yes    | from `create-app` (PKCS#8; `\n` escapes are accepted) |
| `GITHUB_WEBHOOK_SECRET`  | yes    | from `create-app`                                     |
| `ALLOWED_REPOS`          | no     | `owner/repo,owner/other`                              |
| LLM keys and variables   | yes    | whatever your policy uses, e.g. `ANTHROPIC_API_KEY`   |
| `PORT`                   | no     | Node only, default 3000                               |

- Docker: `docker run --env-file .env.review-orchestrator -p 3000:3000 review-orchestrator`
- Cloudflare: put the non-secret values under `vars` in `wrangler.jsonc` and each secret
  with `npx wrangler secret put <NAME>`.

## 4. Turn on the approval features

In `.review-policy.yaml` on the default branch:

```yaml
mode: enforce
approval:
  bot: when_gate_passes # the App approves once every requirement for the level is met
  human: [review, button] # maintainers may approve with a review or the Approve button
```

- If a branch rule requires an approving review, the App's approval counts only when its
  installation has **Contents: write**; `create-app` asks for read. Raise it in the App's
  settings and accept it on the installation, after reading
  [what it allows](github-app-in-actions.md#contents-write-and-required-approvals). Unlike the
  Action, the server does not narrow its token, so the token then has write access too.
- The bot approval is withdrawn when new commits are pushed or the gate stops passing.
- For levels that require a maintainer, the bot only approves after a maintainer has
  approved by one of the accepted methods.
- `comment` approvals (`/review-orchestrator approve <short head SHA>`) exist but are off
  by default: anything that can post comments as you can use them, including a coding
  agent that read a prompt injection. They are never accepted for pull requests that
  change the policy or the triage instructions.

## Security notes

- Webhooks are rejected unless their signature matches `GITHUB_WEBHOOK_SECRET`.
- The server never checks out or runs code from pull requests. The policy is read from
  the base commit, as in the Action.
- An Approve click counts only if the clicking user is a configured maintainer with write
  access and the check belongs to the current head commit. The click cannot be produced
  through GitHub's REST or GraphQL API; an agent that controls your browser could still
  click it.
