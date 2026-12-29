# Running the Action as your own GitHub App

By default the Action uses the workflow's `GITHUB_TOKEN` and posts as
`github-actions[bot]`. You can give it your own GitHub App instead. There is no server to
run, and Claude through GitHub OIDC keeps working.

- **API budget.** `GITHUB_TOKEN` gets 1,000 REST requests per hour per repository, shared
  by every workflow in it. An App installation has its own budget of at least 5,000
  ([GitHub's limits](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api)).
- **Identity.** Reviews, comments, the gate and `approval.bot` come from `<slug>[bot]`, so
  no other workflow can approve as it.

The Approve button and re-evaluation of fork pull requests still need the server
([self-hosting.md](self-hosting.md)).

## 1. Create the App

Under **Settings → Developer settings → GitHub Apps → New GitHub App** (your account or
organization):

- Turn **Webhook → Active** off. No events are needed.
- Repository permissions: **Checks**, **Commit statuses**, **Issues** and **Pull requests**
  read and write; **Contents** read-only.
- Installable on this account only.

Note the **App ID** and the slug (the last part of `github.com/apps/<slug>`), generate a
private key, and install the App on the repository. Use an App of its own: GitHub does not
let an App approve pull requests it opened, and the key should open nothing else.

## 2. Store the key and update the workflow

Save the whole `.pem` file as the repository secret `REVIEW_APP_PRIVATE_KEY`. It must be a
repository (or organization) secret, not an environment secret: the job that re-evaluates on
reviews has no environment. Anyone who can push a branch can use a repository secret from a
workflow, so give the App no more than the permissions above.

```yaml
jobs:
  review:
    uses: shm11C3/review-orchestrator/.github/workflows/review.yml@v0
    # permissions as before
    with:
      app-id: "123456"
      app-slug: my-reviewer
    secrets:
      REVIEW_APP_PRIVATE_KEY: ${{ secrets.REVIEW_APP_PRIVATE_KEY }}
```

With the action directly, pass `app-id`, `app-slug` and `app-private-key`. If one of the
three is missing, the run fails instead of falling back to `github-actions[bot]`.

## 3. Switch over

1. If a branch rule requires `review-gate` **from GitHub Actions**, set its source to any
   source before you merge the workflow change. Otherwise the App's gate does not count and
   nothing can merge.
2. Merge the workflow change. Then push to each open pull request, or update its branch: the
   App does not read what `github-actions[bot]` recorded, so it reviews them afresh, and an
   earlier finding can be reported once more.
3. Check on the first pull request that the App's approval counts, if you rely on
   `approval.bot`.
4. Set the source of `review-gate` to your App, so nothing else can satisfy it.

The end of each run's log says how many requests it sent and how much of the budget is left.
To go back, remove the settings, reverse step 1 and push to the open pull requests again.
