# Releasing

Releases are cut from `main`. [Changesets](https://github.com/changesets/changesets) collects what changed, you bump the versions locally and commit the result, and a manually started GitHub Actions workflow publishes the four packages to npm with provenance and pushes the tags. Nothing publishes on a push or a merge, and nothing publishes from a laptop.

The packages are versioned independently. A release publishes every package that has a new version and skips the rest.

## Before a release

1. Start from a clean, up-to-date `main`:

   ```bash
   git switch main
   git pull --ff-only
   git status
   ```

   `git status` should report nothing to commit.

2. Check that CI is green on the latest commit of `main`.

3. Run `pnpm changeset status`. It lists every package that will get a new version and the bump it gets. Compare that with what you expect to ship. A package that changed but is missing needs a changeset (`pnpm changeset`) merged first; a package that is listed by mistake has a changeset that should be edited or removed.

4. Read the changesets in `.changeset/`. Their text becomes the changelog entry word for word, so fix the wording now, while it is still a small markdown file.

5. Run the same checks the release workflow runs, so a failure shows up here and not halfway through a publish:

   ```bash
   pnpm install --frozen-lockfile
   pnpm build
   pnpm lint:pkg
   pnpm smoke
   pnpm test
   ```

## Cutting the release

1. Bump the versions:

   ```bash
   pnpm changeset version
   ```

   This raises each affected `version`, updates the ranges packages use for each other, writes each package's `CHANGELOG.md` and deletes the changesets it consumed.

2. Review the whole diff before committing.
   - Each version is the one `pnpm changeset status` promised.
   - Each new `CHANGELOG.md` section reads well and names only things users can see.
   - No file outside `package.json`, `CHANGELOG.md` and `.changeset/` changed. Run `pnpm install` once; if `pnpm-lock.yaml` changed, include it, because CI installs with `--frozen-lockfile`.

3. Commit with the message `chore(release): version packages` and push to `main`, through a pull request if `main` is protected.

4. Wait for CI to pass on that commit.

5. Start the **Release** workflow: in the repository on GitHub, open Actions, choose Release, press Run workflow on the `main` branch and type `publish` in the confirm box. From a terminal:

   ```bash
   gh workflow run release.yml --ref main -f confirm=publish
   ```

   The job is skipped, and publishes nothing, if the repository is private or if the confirm box holds anything other than `publish`. When it runs, it installs from the lockfile, builds, runs `pnpm lint:pkg`, `pnpm smoke` and the unit tests, runs `changeset publish` with provenance, and pushes the tags that command created.

## After a release

1. Check that each package is on npm at the new version. The command prints the version it finds, and an error if there is none:

   ```bash
   npm view @mynakit/cloud-api version
   npm view @mynakit/webhooks version
   npm view @mynakit/campaigns version
   npm view @mynakit/mcp version
   ```

   A new version can take a minute to show up. The package page on npmjs.com should also show the provenance badge.

2. Install the published packages in an empty scratch project, away from this repository, and use them:

   ```bash
   mkdir scratch && cd scratch
   npm init -y
   npm pkg set type=module
   npm install @mynakit/cloud-api @mynakit/webhooks @mynakit/campaigns @mynakit/mcp
   node -e "import('@mynakit/cloud-api').then((m) => console.log(Object.keys(m).length))"
   npx myna-mcp --help
   npx myna-webhooks --help
   ```

3. Check the tags. `changeset publish` creates one per package, named like `@mynakit/cloud-api@0.1.0`, and the workflow pushes them:

   ```bash
   git fetch --tags
   git tag --list '@mynakit/*'
   ```

   If one is missing, create it on the version commit and push it.

4. Write the GitHub release notes, one release per package and tag. The body is the section of that package's `CHANGELOG.md` for the new version:

   ```bash
   gh release create '@mynakit/cloud-api@0.1.0' --title '@mynakit/cloud-api 0.1.0' --notes-file notes.md
   ```

## Fixing a bad release

A version number on npm is used once and cannot be reused, so a mistake is fixed by shipping the next version.

1. Mark the bad version so installs warn about it and say where to go:

   ```bash
   npm deprecate '@mynakit/cloud-api@0.1.0' 'Broken release, use 0.1.1 or later'
   ```

2. Fix the problem on `main`, add a changeset with a `patch` bump, and run the whole routine again.

3. Do not unpublish. For 72 hours after publishing, npm lets you remove a version that nothing depends on. Use that only for a version that must not exist at all, such as one that shipped a secret, and revoke the secret first. After 72 hours, never unpublish: deprecate and publish a patch.

If the workflow fails part way, some packages may already be on npm. Fix the cause and start the workflow again. Changesets skips every version that is already published and publishes the rest. Push any missing tags as described above.

## The first release

The steps below are needed once, before the first run of the Release workflow, and are done by the repository owner.

1. The `@mynakit` organization must exist on npm and the publishing account must be able to publish to it. Before creating it, check on npmjs.com that no organization or user named `mynakit` exists yet; the creation form refuses a taken name. `npm view @mynakit/cloud-api` answers with a 404 until the first publish, which only shows that nothing is published under the scope.

2. The repository must be public. The workflow skips every run while it is private.

3. On release day, create a granular npm access token with read and write access to packages, limited to the `@mynakit` scope, with "bypass two-factor authentication" allowed (the workflow cannot type a code) and an expiry of a few days, and store it as the repository secret `NPM_TOKEN` (Settings, Secrets and variables, Actions). The workflow reads it only in the publish step. npm is phasing out tokens that bypass two-factor authentication for publishing, so this token is for the first release only; step 5 replaces it.

4. The first release publishes `0.1.0` of each package, from the changesets already in `.changeset/`.

5. After the first publish, npm's trusted publishing can replace the token. For each package, add this repository and the `release.yml` workflow as a trusted publisher in the package's settings on npmjs.com. The workflow already has the `id-token: write` permission it needs. Trusted publishing needs npm 11.5.1 or later, newer than the one that ships with Node 22, so add a step that installs a current npm to the workflow first. Once a release has gone through that way, delete the `NPM_TOKEN` secret and the `NODE_AUTH_TOKEN` line in the publish step.
