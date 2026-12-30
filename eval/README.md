# Reviewer evaluation

`eval-review` reviews past commits again and compares reviewers: how many known problems each one
reports, and what else it reports. It never writes to GitHub.

- `hardware-visualizer.jsonl`: 31 commits of shm11C3/HardwareVisualizer. 19 hold the 28 problems
  that CodeRabbit reported and Claude missed on the same commit, each later fixed or tracked in an
  issue. On the other 12, neither reported anything.
- `hardware-visualizer-later-pushes.jsonl`: 21 commits pushed after a pull request's first review.
  Use it for a reviewer that does not do the first review. 14 hold 20 problems: 5 that CodeRabbit
  reported and Claude missed (those 4 commits are in the first set too), and 15 that Claude
  itself reported there and the author fixed (cause `found-by-claude`). On the other 7, no reviewer
  reported anything.
- `policy.yaml`: `baseline` (the setup those reviews ran with), `rules`, `intent`,
  `changed-files`, `two-stage`, `both`, `claude-code` (`baseline` through Claude Code), `local`
  (a model on this machine), and `cloudflare` (DeepSeek on Workers AI).

```bash
export ANTHROPIC_API_KEY=...
git clone https://github.com/shm11C3/HardwareVisualizer /tmp/hwv
npm run cli -- eval-review --cases eval/hardware-visualizer.jsonl --clone /tmp/hwv \
  --policy eval/policy.yaml \
  --reviewer baseline --reviewer both --runs 3 --out eval-results.jsonl
```

That makes 31 cases x 2 reviewers x 3 runs = 186 reviews, and a two-stage review makes about twice
the calls. Start with `--limit 3 --runs 1` to see the cost.

The commits are read from the clone, and those it lacks are fetched, so a run does not use up the
GitHub API limit that `GITHUB_TOKEN` shares with the reviews of the same repository. In GitHub
Actions the Claude OIDC variables work too, as they do for the Action (docs/anthropic-oidc.md).
There, write the result with `--report`: standard output also carries the command that masks the
OIDC token, so it must not be saved.

### With a Claude plan instead of an API key

`claude-code` runs the Claude Code program of this machine with its own sign-in, so the reviews
count toward that Claude plan's usage limits. Sign in once with `claude`, then:

```bash
npm run cli -- eval-review --cases eval/hardware-visualizer-later-pushes.jsonl --clone /tmp/hwv \
  --policy eval/policy.yaml --reviewer claude-code --limit 3 --concurrency 1 --out eval-results.jsonl
```

Claude Code reviews only your own pull requests, so this also needs a GitHub token of yours
(`GITHUB_TOKEN`, or `gh auth login`). A case that is not yours, or whose commit is no longer in its
pull request, is recorded as an error. The judge runs through Claude Code too. API keys in the environment are not used. Set
`CLAUDE_CODE_COMMAND` to the program's path when `claude` is not found.

### Other models

`local` expects a server at `http://127.0.0.1:8080/v1` with a context of 65,536 tokens
([how to start one](../docs/queue-worker.md#with-a-local-model)); change `model` in `policy.yaml` for a
server that needs the name. `cloudflare` needs `CLOUDFLARE_ACCOUNT_ID` and
`CLOUDFLARE_API_TOKEN` (a token with only the Workers AI permissions) and is billed per token.

```bash
npm run cli -- eval-review --cases eval/hardware-visualizer-later-pushes.jsonl --clone /tmp/hwv \
  --policy eval/policy.yaml --reviewer local --judge claude-code \
  --concurrency 1 --out eval-local.jsonl
```

To compare models fairly:

- Use the same cases, `--runs` and `--judge` for each. Without `--judge`, the first reviewer judges its
  own findings.
- Run a local model with `--concurrency 1`, or the seconds per run mean nothing.
- Start with `--limit 3`. Runs that fail there usually mean that the server and the model do not
  handle tools together.
- Look at **Diff not read in full** next to the rates: that diff did not fit the context, or the model did
  not read it all. In production such a pull request waits for a maintainer. 43 of the 52 cases have at most 60,000 characters
  of diff, and the largest has about 117,000.

## Reading the result

- **Known problems reported** is recall on problems the baseline missed once. It is biased against
  the baseline: a variant is better only if it beats `baseline` in the same evaluation, not if it
  beats zero. The problems Claude found on its own are not in the set.
- In the set of later pushes, most problems were found by the baseline itself. There a variant that
  misses many `found-by-claude` problems loses something, but `baseline` has the advantage on them.
  The two causes answer different questions, so read their rows separately.
- The earlier findings and replies of the pull request are not given to the reviewer, unlike in a
  real review of a later push.
- **Findings on cases without known problems** are possible false positives. Nobody has proven those
  commits free of defects, so read the findings in the `--out` file before you count them.
- Results vary between runs. Use at least three, and do not read much into a few problems' difference.
- A model decides whether a finding reports a known problem. Check its matches in the `--out` file.
- The prompts were written after reading these problems, so a gain here can overstate the gain on
  new pull requests. Add new misses as cases, and confirm on pull requests that are not in the set.
- A case's `body` is the summary of today's description, without what hints at an expected problem.
  It was edited after some of these commits, so it can promise something the commit does not do yet.
  Cases without `body` have no description. Linked issues are never read.
- With `previous`, the reviewer sees that it read that head, but not what it found there. In the set
  of later pushes this only matters to `changed-files`. 4 of the 20 problems there are in files that
  did not change since `previous`.

## Adding a case

One JSON object per line: `id`, `repo`, `pr`, `title`, `base` and `head` (full commit SHAs) and
`expected`, a list of `{ id, path, problem, cause }`. Write `problem` in your own words, so that
someone who has not seen the pull request can tell whether a finding reports it. `cause` only groups
the results. Optional: `previous`, the head this reviewer reviewed before, and `body`,
the description. Leave out of it whatever gives an expected problem or its fix away.
