# Contributing

Thanks for helping. Small, focused pull requests are easiest to review.

## Set-up

Requires Node 22 (see `.nvmrc`) and Corepack.

```bash
corepack enable
pnpm install
pnpm test
```

| Command | What it does |
|---|---|
| `pnpm test` | Unit and end-to-end tests (no network, no Meta account) |
| `pnpm lint` | Biome lint and format check (`pnpm format` to fix) |
| `pnpm typecheck` | `tsc --noEmit` in every package |
| `pnpm build` | Build every package |
| `pnpm lint:pkg` | publint and Are the Types Wrong? on every built package |
| `pnpm smoke` | Install the packed tarballs into a scratch project and use them (after `pnpm build`) |
| `pnpm test:live` | Tests against a real test number; see below |
| `pnpm docs:api` | API reference into `docs/api/` |

## Rules of the road

- **Untested public API is a bug.** Every exported function or method has a unit test. Behaviour that crosses HTTP has an end-to-end test against the fake Graph API.
- **Types come from Zod schemas** in Meta's wire format ([ADR 0002](docs/adr/0002-zod-as-source-of-types.md)). Schemas are loose: unknown fields pass through.
- **Cite Meta's docs** when encoding a limit, an error code or a quirk. Put the page name in a comment or the test name.
- **Conventional commits:** `feat(cloud-api): send reactions`, `fix(webhooks): …`, `docs: …`.
- **Changesets:** run `pnpm changeset` for any change to a published package.
- **Decisions:** if a reviewer could reasonably ask "why this way?", add an ADR in `docs/adr/`.

## Live tests

Live tests run against your own Meta test number and never in CI. Put credentials in your shell or an untracked `.env.local`; never commit them.

```bash
export MYNA_LIVE_ACCESS_TOKEN=...      # token for your Meta test app
export MYNA_LIVE_PHONE_NUMBER_ID=...   # your test number's phone-number id
export MYNA_LIVE_TO=...                # an allow-listed recipient who messaged the number in the last 24 h
pnpm test:live
```

## Recorded fixtures

Contract fixtures are real responses from a test number. Before committing one, replace phone numbers, ids, names and tokens with obviously fake values (`15550001111`, `wamid.TEST…`).

## Releases

Maintainers cut releases from `main`: a local version bump, then a manually started workflow that publishes to npm. The steps are in [docs/releasing.md](docs/releasing.md). `pnpm lint:pkg` (publint and Are the Types Wrong? on every package) and `pnpm smoke` (installs the packed tarballs into a scratch project and uses them) run in CI and are worth running after a change to a package's `exports`, `files` or `bin`.
