---
status: accepted
date: 2026-10-01
supersedes: 0004
---

# Verify raw bytes, claim event keys before dispatch, answer within a time budget

## Context and problem statement

[ADR 0004](0004-webhook-verification-and-idempotency.md) set the shape of webhook handling: verify the signature over the raw bytes, deduplicate per event rather than per body, and never make Meta wait on application work. Designing the router in detail showed four places where that record is either too vague or promises more than a small library should carry:

- It does not say **when** an event's key is recorded. Recording it after the handler succeeds lets a redelivery run a handler that is still in flight, or retry one that failed, which the application cannot tell apart from a new event.
- "Acknowledge, then dispatch" assumes the process keeps running after it answers. Serverless runtimes may freeze or stop a function once the response is sent, so work started afterwards can vanish.
- It promises a Redis store, a BullMQ adapter and adapters for Express, Fastify and Next.js. Each is a dependency or a framework type to keep up with, and none is needed to use the router.
- It leaves open what happens to events that have no stable key.

Meta's behaviour is unchanged: deliveries are at least once, unordered and batched (up to 1 000 updates and 3 MB per body); a non-200 answer is retried with decreasing frequency for up to 7 days; retries produce duplicates, sometimes in a different batch; and a subscription that keeps failing can be disabled.

## Decision drivers

- Reject forged payloads before anything is parsed, without leaking timing information
- Run each event's handlers at most once per key, even when the same event arrives in different bodies
- Never answer anything but 200 for a correctly signed body, except when deduplication cannot be trusted and the application has said to refuse
- Keep handler work inside the request on runtimes that stop at the response, and keep the response fast everywhere
- No dependency beyond `@mynakit/cloud-api`, and no framework types

## Considered options

- **When to record a key:** after the handler succeeds · **before any handler runs**
- **Store:** `SeenStore` with in-memory and Redis implementations · **a `DedupeStore` interface with an in-memory implementation only**
- **Dispatch:** answer first, then dispatch · always enqueue inside the library · **await handlers within a time budget by default, with background dispatch as an option**
- **Adapters:** one per framework (Express, Fastify, Next.js) · **a Node `http` listener and a fetch handler**

## Decision outcome

This record supersedes ADR 0004 and restates its outcome with these changes.

- **Signature.** HMAC-SHA256 of the exact request bytes, keyed with the app secret. The `X-Hub-Signature-256` header must appear once and be `sha256=` followed by 64 hex digits; the digest is compared in constant time against every configured secret, with no early exit, so the time taken does not reveal which secret matched. One or two secrets are accepted, for rotation. The body cap is checked before the HMAC. A missing, malformed or wrong signature gets 401, and nothing is decoded, parsed, claimed or dispatched. The router takes the raw bytes as a `Uint8Array`, never a string or a parsed object.
- **Handshake.** `hub.verify_token` is compared by hashing both sides with SHA-256 and comparing the hashes in constant time, so neither the token nor its length leaks. The challenge is echoed as plain text only after the mode and token match.
- **Per-event keys.** Every event gets a key built from Meta's own identifiers:
  - messages: `message:{id}`
  - statuses: `status:{id}:{status}`
  - template status, quality and category updates: the template id, the new value and `entry.time`
  - account, phone number quality and name updates: the business account id, the event or decision, and `entry.time`
  - marketing preference changes: the user, category, value and timestamp

  `entry.time` keeps a genuine repeat (approved, paused, approved again) from being dropped as a duplicate. If Meta re-stamps a redelivery, the duplicate reaches the handler, which is the safe direction.
- **Events without a stable key are not deduplicated.** System, app and account errors (`platform.error`) and changes of fields the router does not type (`change.unknown`) dispatch on every delivery, and their names say so.
- **Claim before dispatch.** After the signature and parsing, every key of the body is claimed in the store, in order, before the first handler runs and before the response. A claimed key is never handed to a handler again within its time to live, so a redelivery never retries a failed or slow handler. Handlers own their retries, as before, and should be idempotent anyway.
- **`DedupeStore`.** The store is an interface of two calls, `claim(key, ttlSeconds)` (true the first time a key is seen within its TTL) and `release(key)`, shaped so that a shared store maps them to `SET key 1 NX EX ttl` and `DEL`. Only an in-memory store ships: bounded, oldest-first eviction, lazy expiry, per process. The default TTL is 24 hours; the README shows a shared store and suggests a TTL of up to 7 days for several instances.
- **Store failure.** With `dedupeFailure: 'open'` (the default) a failing store lets every event through and reports the failure; a duplicate reaching an idempotent handler is better than a lost event. With `'closed'` the router releases the keys it claimed in that request (best effort) and answers 503, so Meta redelivers once the store is back.
- **Dispatch within a budget.** By default the router awaits the handlers, in document order and one at a time, and answers when they finish or when `dispatchBudgetMs` (3 seconds) runs out, whichever comes first. When the budget runs out, the handler call in flight is aborted through its `AbortSignal`, the timeout is reported, and the rest of the body keeps dispatching after the response. `dispatch: 'background'` answers first and then dispatches the same way, for long-running servers. Keys are claimed before the response in both modes.
- **Always 200 once the signature is valid.** Parse failures, invalid items, handler errors and timeouts go to an `onError` hook; an `onError` that throws is ignored. The one exception is a fail-closed store failure (503).
- **No queue in the library.** Heavy work belongs on the application's own queue. The router exposes `dispatch(payload)` for a worker that has already verified and parsed a body, so a handler can enqueue the payload and a worker can split, deduplicate and dispatch it later against the same store.
- **Two adapters.** `toNodeListener(router)` serves Node `http`, and also Express, whose request and response are Node's (including a body that `express.raw()` has already read). `toFetchHandler(router)` serves anything built on `Request` and `Response`: Next.js route handlers, Hono, Bun and Deno. Fastify is a short recipe on the Node listener with a buffer body parser. Both adapters stop reading at the body cap.
- **Status ordering.** The forward-only reducer (`nextStatus`, `isTerminalStatus`) lives in `@mynakit/cloud-api` next to the status schema, so campaigns uses it without depending on the router; the router package re-exports it. `played` (a voice message was played) ranks above `read`; `failed` and `deleted` stay terminal, and `deleted` is still not a failure.

Recording a key only after success was rejected because a redelivery during a slow handler would run it twice, and a failed handler would be retried by Meta's schedule instead of the application's. Always enqueueing inside the library would make a queue a dependency of every user. Answering first was kept as an option rather than the default because it loses work on runtimes that stop at the response. Per-framework adapters were rejected because the two generic ones already cover those frameworks with no framework types in the package.

### Consequences

- Good: a redelivery, in the same body or a different batch, never reaches a handler twice within the TTL, and a store outage has a documented, configurable outcome.
- Good: the default works the same on a long-running server and on a serverless runtime, and Meta's concurrent deliveries bound the concurrent handler work.
- Good: the package has one runtime dependency and no framework types; Express and Fastify users get a recipe instead of an extra package.
- Bad: a handler that fails after its key was claimed is not retried by Meta's redelivery. Applications that need retries enqueue the work and retry it themselves.
- Bad: a handler slower than the budget finishes after the response, so on runtimes that stop at the response it can be cut short. The README advises handlers that only enqueue.
- Bad: shared deduplication across instances needs a store the application writes against the interface; only the in-memory one ships.

## More information

- Meta: "Webhooks" (payload size, retries and duplicates), "Status messages webhook reference", and Graph API "Webhooks: Getting Started" (verification requests and the signature).
- The app must also be subscribed to each business account (`subscribed_apps`) or nothing arrives. The README covers this setup step.
