---
status: accepted
date: 2026-10-01
---

# Use pnpm workspaces with tsup, Vitest, Biome and Changesets

## Context and problem statement

Myna ships four packages that version independently but change together, such as a new webhook type touching `cloud-api` and `webhooks`. Outside contributors should be able to clone, install and run the tests in a minute without learning a build system.

## Decision drivers

- One `pnpm install && pnpm test` for the whole repo
- Few moving parts for contributors; no generators, plugins or project graphs
- Independent semver and changelogs per package
- Fast feedback: lint, typecheck and test in seconds

## Considered options

- pnpm workspaces + tsup + Vitest + Biome + Changesets
- Nx (or Turborepo) on top of the same tools
- npm or Yarn workspaces

## Decision outcome

Chosen: **pnpm workspaces with tsup, Vitest, Biome and Changesets**, Node 22 LTS, ESM only, TypeScript strict.

- **pnpm** gives strict dependency isolation, so a package cannot import what it does not declare. Workspaces need no extra tool.
- **tsup** bundles each package's JavaScript; `tsc` emits the declarations, so the published types are exactly what the compiler sees.
- **Vitest** runs every package's tests from one root config, with `unit` and `live` projects.
- **Biome** replaces ESLint plus Prettier with one fast binary and one config file.
- **Changesets** records the intended bump and changelog text in the PR that makes the change.
- **TypeDoc** builds API docs from the TSDoc comments on public exports.
- **ESM only, Node ≥ 22.** The global `fetch` and `AbortSignal.timeout` remove HTTP dependencies and polyfills. Dual CJS builds double the surface for little gain in 2026.
- **TypeScript 6.0 pinned.** The native TypeScript 7 compiler does not yet expose the API that TypeDoc depends on; upgrading is a tracked chore.

### Consequences

- Good: a contributor needs Node 22 and Corepack, nothing else.
- Good: each package's build is a two-line script.
- Bad: no task caching; full CI runs every task. At four packages that is seconds. Revisit if CI exceeds five minutes.
- Bad: CommonJS consumers must use dynamic `import()` or a bundler.

## More information

`.npmrc` sets `package-import-method=copy` so installs work on filesystems without hard-link support.
