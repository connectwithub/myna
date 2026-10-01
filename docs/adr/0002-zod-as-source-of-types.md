---
status: accepted
date: 2026-10-01
---

# Make Zod schemas in Meta's wire format the single source of types

## Context and problem statement

Every payload Myna sends or receives — outbound messages, API responses, webhook envelopes — needs a TypeScript type and a runtime check. Meta adds fields and message types without notice. Hand-written interfaces drift from runtime checks, and strict checks break production the day Meta adds a field.

## Decision drivers

- Types and runtime validation must not drift
- New fields from Meta must not break consumers
- Developers should be able to read Meta's docs and Myna's types side by side
- Exhaustive handling of message and status types should be compiler-checked

## Considered options

1. Zod schemas, types inferred with `z.input` / `z.output`
2. TypeScript interfaces plus a separate validator
3. Generate types from Meta's published OpenAPI description
4. Idiomatic camelCase domain types with a mapping layer

## Decision outcome

Chosen: **option 1**, with these rules.

- **Wire format, not a translation.** Schemas use Meta's field names (`messaging_product`, `wa_id`, `biz_opaque_callback_data`), so the Meta reference applies directly. Convenience helpers such as `sendText({ to, body, previewUrl })` sit on top and build wire payloads; they never replace them.
- **Loose objects.** Every object schema is `z.looseObject`: unknown keys pass through untouched in both directions. Required fields are the ones Myna actually relies on.
- **Discriminated unions.** Outbound messages, inbound messages and statuses are discriminated on `type` or `status`. Inbound unions end in an explicit unknown-type branch rather than failing, so a new Meta message type is delivered to the handler as `unknown`, not dropped.
- **One limits module.** Length caps (text 4096, caption 1024, …) live in `LIMITS` and are referenced by schemas, helpers and the simulator.
- **Validate before sending.** Input is parsed before any network call. A failure throws `ValidationError` with Zod's issue paths, and nothing reaches Meta.
- **Validate responses leniently.** A 2xx body that lacks a field Myna needs throws `UnexpectedResponseError` with the raw body attached, the clearest signal of a Graph API version change.

Option 2 duplicates every shape. Option 3 was rejected because the published description lags the docs, does not cover webhook payloads, and produces types too wide to give useful errors. Option 4 doubles the surface and makes every Meta doc example need translating.

### Consequences

- Good: one definition per payload, with runtime and compile-time checks agreeing by construction.
- Good: Meta's additions flow through without a release.
- Bad: snake_case leaks into application code that uses the low-level `send()`. The helpers exist for the common paths.
- Bad: Zod becomes a runtime dependency. Zod 4 is tree-shakable and small enough.

## Validation

Contract tests parse responses recorded from a real test number with these schemas. A schema that rejects a real response fails CI.
