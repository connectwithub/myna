# Changesets

Every pull request that changes a published package adds a changeset:

```bash
pnpm changeset
```

Pick the affected packages and the semver bump, then write one or two sentences for the changelog. Releases are cut from `main` by a maintainer; the routine is in [docs/releasing.md](../docs/releasing.md).
