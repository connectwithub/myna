---
"@mynakit/webhooks": minor
---

First release of `@mynakit/webhooks`: a framework-free router for the WhatsApp Cloud API's webhooks, and a webhook simulator.

- `WebhookRouter` answers Meta's verification handshake, comparing the verify token in constant time. It checks `X-Hub-Signature-256` as an HMAC-SHA256 over the raw request bytes, never a re-serialised body, against one or two app secrets in constant time with no early exit. A missing, malformed or wrong signature gets 401 and nothing is parsed. The body cap (4 MiB by default) is checked before the signature.
- Once the signature is valid the answer is always 200, whatever parsing and the handlers do; their problems go to `onError`, whose default line holds the phase, the event name and the error message, never the event's content or key. The one exception is a failing dedupe store with `dedupeFailure: 'closed'`, which answers 503 so Meta redelivers.
- Payloads split into 35 typed events (`WEBHOOK_EVENT_NAMES`, `toWebhookEvents`): every inbound message type, every status, platform errors, template, account and phone number updates, marketing preference changes, and a fallback for fields that are not typed. Errors carry `classifyMetaError`'s category, and users Meta names only by a business-scoped user id are supported. Handlers register with `on()` by name, group or `'*'` and run in document order.
- Deduplication per event, with keys built from Meta's identifiers and claimed in a `DedupeStore` before any handler runs, so a redelivery, in the same batch or another, never reaches a handler twice within the TTL. `MemoryDedupeStore` ships; the interface maps onto `SET NX EX` and `DEL` for a shared store.
- Handlers are awaited within `dispatchBudgetMs` (3 s) by default, each with an `AbortSignal`, or run after the response with `dispatch: 'background'`. `router.dispatch(payload)` serves a queue worker.
- Adapters: `toNodeListener` for `node:http` and Express, and `toFetchHandler` for Next.js route handlers, Hono, Bun and Deno.
- The forward-only status reducer `nextStatus` and `isTerminalStatus`, re-exported from `@mynakit/cloud-api`, and `computeSignature` and `verifySignature` for code that does its own HTTP handling.
- `@mynakit/webhooks/simulator`: `WebhookSimulator` builds signed, realistic payloads for every event, delivers them in process or over HTTP to loopback hosts only (others need `allowRemote`), turns sends accepted by the fake Graph API into status webhooks, and replays recorded webhooks. `loadRecordedWebhooks` and `SIMULATOR_DEFAULTS` come with it.
- The `myna-webhooks` command line: `send`, `replay` and `events`.
