# Releasing

Maintainer checklist. Users consume `shm11C3/review-orchestrator@v0`, so a release is only
done when the tag, the release notes, the moved major tag and (for the first release, and
whenever you want the listing refreshed) the Marketplace listing are all in place.

## Checklist

1. On the default branch, with CI green, confirm the committed bundles are current:
   `npm run check && npm run build && git diff --exit-code -- dist/`. CI enforces the same.
2. Pick the version. While the major version is 0, breaking changes bump the minor
   version. Pre-release tags such as `v0.5.0-rc.1` are allowed.
3. Create and push the tag on a commit that is on the default branch:

   ```bash
   git tag -s v0.5.0 -m v0.5.0   # or git tag v0.5.0
   git push origin v0.5.0
   ```

4. The `release` workflow (`.github/workflows/release.yml`) starts on the tag push. It:
   - rejects tag names that are not `vMAJOR.MINOR.PATCH[-prerelease]`;
   - rejects a tagged commit that is not on the default branch;
   - creates the GitHub release with generated notes (a pre-release for `-` tags);
   - moves the major tag (`v0` for `v0.x.y`) to the tagged commit, or creates it. It only
     moves forward, and it never moves for a pre-release.

   It uses only `gh` and the workflow's `GITHUB_TOKEN`, so there is no third-party action
   to pin in `actions.lock`.

5. Check the result: the release exists, its notes read well (edit them in the UI if not),
   and `git ls-remote origin refs/tags/v0 refs/tags/v0.5.0` shows the same commit.
6. Publish to the Marketplace (manual, see below), if this release should be listed.

If the workflow fails after the release was created, fix the cause and re-run the failed
job: creating the release is skipped when it exists, and moving the tag is idempotent.

If you use tag protection or a tag ruleset, allow the `v*` major tags to be updated by
GitHub Actions, otherwise the forced move of `v0` is rejected.

## Publishing to the GitHub Marketplace (manual)

Marketplace publishing is a checkbox in the release form of the web UI; there is no
supported API or `gh` flag for it, so the workflow does not do it.

One-time prerequisites: the repository is public, `action.yml` is in the repository root,
the action `name` is unique on the Marketplace, the maintainer account has two-factor
authentication, and the GitHub Marketplace Developer Agreement has been accepted (the
release form asks for it the first time).

For each version you want listed:

1. Open the release created by the workflow (Releases > the tag > Edit).
2. Tick "Publish this Action to the GitHub Marketplace". GitHub shows the checks it ran on
   `action.yml`; fix any it reports.
3. Fill in the fields:
   - Primary category: Code review.
   - Another category (optional): Security.
   - Branding: nothing to enter in the form. The icon (`shield`) and color (`blue`) come
     from `branding` in `action.yml`.
   - Name, description and README: taken from `action.yml` and `README.md`.
   - Release title and notes: the ones the workflow generated.
4. Click "Update release".

Confirm on the first publish whether GitHub accepts the repository's own workflow files
(`.github/workflows`) next to the action; if it refuses, that needs a decision before
listing (for example a dedicated action-only repository), not a workaround here.
