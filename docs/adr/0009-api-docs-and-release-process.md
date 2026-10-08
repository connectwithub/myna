---
status: accepted
date: 2026-10-08
---

# Publish the API reference from TypeDoc and release by hand

## Context and problem statement

Readers need two things the source alone does not give them: a browsable reference for every export of the four packages, and versions they can install. Each package README already carries the narrative and a sixty-second example that the test suite runs, and `docs/` carries the architecture and these records. What is missing is the reference, and a process for turning commits into npm releases.

Myna is small, has one maintainer and is pre-1.0. Publishing to npm cannot be taken back cleanly: a version number is used up once it exists, and these packages sit in the path of messages sent to real people, so an accidental release costs more than a delayed one. Two of the services involved only work from a public repository: GitHub Pages on a free plan, and npm provenance, which attests that a tarball was built from a given commit in a public repository. Until the repository is public, no automation may deploy or publish anything, and nothing may fail because of that.

## Decision drivers

- A reference generated from the code's own comments, so it cannot drift from the exports
- No second place to write narrative: the READMEs and `docs/` are the prose
- Every publish is a deliberate act by the maintainer, tied to a reviewed commit
- Consumers can verify where a package came from
- Nothing deploys or publishes while the repository is private, and no job goes red for it
- Few moving parts for one maintainer

## Considered options

- TypeDoc output on GitHub Pages, with no docs framework
- A docs framework (Docusaurus, VitePress, Starlight) with the reference embedded
- READMEs only, with no generated reference
- Changesets' release pull request and publishing on every merge to `main`
- Publishing from the maintainer's machine
- **Versions cut locally, publishing from one manually dispatched workflow**

## Decision outcome

Chosen: **TypeDoc on GitHub Pages, and manual releases through a guarded workflow**.

**The API reference.**

- TypeDoc reads the four packages and merges them into one site (`typedoc.json`, `pnpm docs:api`, output in `docs/api/`, which is not committed). The root README is its landing page, and the architecture, these records and the contributor documents are included as pages.
- `.github/workflows/docs.yml` builds the packages and the reference on every push to `main` and on manual dispatch. The `deploy` job publishes the result to GitHub Pages at `https://connectwithub.github.io/myna/`, and only when the repository is public. While it is private the reference is built and then dropped.
- No docs framework. A framework would add a second toolchain and a second place for prose to go stale, for four packages whose prose already sits next to the code and is tested there. The reference is generated, so the one thing a framework would add is a nicer theme.
- TypeDoc is set to warn about undocumented and unexported symbols and unresolved links. `pnpm docs:api` runs in CI on every pull request and is kept free of warnings.

**Releases.**

- Contributors add a changeset to every pull request that changes a package, as before ([ADR 0001](0001-monorepo-tooling.md)).
- The maintainer cuts a version locally with `pnpm changeset version`, reads the generated changelogs and commits the result to `main`. Nothing opens or merges a version pull request.
- Publishing happens only in `.github/workflows/release.yml`, which runs on manual dispatch and nothing else. The dispatcher must type `publish` as an input, or the job is skipped, and the job runs on a public repository only. It builds the packages from the dispatched commit, checks the packed packages, runs the unit tests and then publishes with npm provenance.
- All four packages share one release train but keep their own version numbers, as Changesets does by default: a release publishes every package with a new version and skips the rest, and each package's changelog says which versions of the others it was tested with when that matters. They start at 0.1.0 together. The toolkit stays on 0.x until its API has carried a real application. Until then a minor version may break, and the changelog says so.

The release steps, in order, are in [releasing](../releasing.md).

Changesets' release pull request is the usual way to automate this, and it was rejected because it publishes on a merge: a merge is a smaller act than a publish, and a toolkit that sends messages to real people should have a person decide at the moment of publishing. Publishing from a laptop was rejected because it carries no provenance and depends on the state of one machine. A docs framework was rejected as above, and READMEs alone because a reader looking for one option of one method needs a reference, not a chapter.

### Consequences

- Good: the reference is built from the same comments and exports that are published, so it cannot describe a function that does not exist.
- Good: every publish is a typed confirmation, from a commit the maintainer has already read, with provenance linking each tarball to that commit.
- Good: a private repository has green workflows. The docs build still runs, so a broken reference is found before the repository goes public, and the deploy and publish steps are skipped.
- Bad: no automatic version pull requests. A change that nobody turns into a release waits until the maintainer cuts one.
- Bad: a human in the loop for every publish, including a one-line fix to one package.
- Bad: the site is rebuilt after each push, so it trails `main` by one workflow run, and it tracks `main` rather than the last release: it can describe API that is not on npm yet.
- Bad: GitHub Pages and provenance need a public repository on a free plan, so neither can be tried end to end until then.

## More information

- [releasing](../releasing.md): how to cut and publish a version.
- [ADR 0001](0001-monorepo-tooling.md): chose Changesets and TypeDoc. This record keeps both and keeps versions per package.
- Pages must be enabled in the repository settings with the "GitHub Actions" source before the first deploy.
