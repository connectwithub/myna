# Architecture decision records

Decisions a contributor could reasonably question, in [MADR](https://adr.github.io/madr/) format. One decision per record. Records are immutable once accepted; a change of mind is a new record that supersedes the old one.

| # | Decision | Status |
|---|---|---|
| [0001](0001-monorepo-tooling.md) | pnpm workspaces with tsup, Vitest, Biome and Changesets | accepted |
| [0002](0002-zod-as-source-of-types.md) | Zod schemas in Meta's wire format are the single source of types | accepted |
| [0003](0003-error-taxonomy.md) | Six error categories with a retryable flag; sends are never retried blindly | accepted |
| [0004](0004-webhook-verification-and-idempotency.md) | Verify raw bytes, dedupe per event, acknowledge fast | superseded by 0006 |
| [0005](0005-campaign-scheduling-model.md) | Atomic claims and run attempts instead of leader election | superseded by 0007 |
| [0006](0006-webhook-router-and-dedupe.md) | Verify raw bytes, claim event keys before dispatch, answer within a time budget | accepted |
| [0007](0007-one-job-per-recipient.md) | Enqueue one job per recipient, in batches | accepted |
| [0008](0008-mcp-safety-model.md) | Guard the MCP server with explicit recipients, an allow list and a dry run | accepted |
| [0009](0009-api-docs-and-release-process.md) | Publish the API reference from TypeDoc and release by hand | accepted |
| [0010](0010-identify-users-by-business-scoped-user-id.md) | Identify users by business-scoped user id, phone number as fallback | accepted |

New record: copy the newest one, take the next number, keep the title an imperative phrase.
