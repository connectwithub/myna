---
status: superseded by 0006
date: 2026-10-01
---

# Verify raw bytes, dedupe per event, acknowledge fast

## Context and problem statement

Meta delivers webhooks at least once, unordered, and batched. It redelivers when the endpoint is slow or returns non-2xx, and it can disable a subscription after sustained failures. The same event can arrive inside different batches, so identical events do not always have identical bodies. Signatures cover the exact bytes Meta sent.

## Decision drivers

- Reject forged payloads without leaking timing information
- Process each event once, even when the body differs between deliveries
- Never make Meta wait on application work
- No framework lock-in

## Considered options

- Dedupe key: hash of the raw body · **per-event key** · none (handlers must be idempotent)
- Processing: inline in the request · **acknowledge, then dispatch** · always enqueue inside the library

## Decision outcome

- **Signature.** HMAC-SHA256 of the raw request bytes, keyed with the **app secret** (not the verify token). It is compared with the `sha256=` header by length, then in constant time. Two secrets can be configured during rotation. The router accepts a `Buffer`, never a parsed object, so a framework's JSON parser cannot re-serialise the body first.
- **Handshake.** The `GET` verification compares `hub.verify_token` in constant time and echoes `hub.challenge`.
- **Per-event dedupe.** Each event gets a stable key:
  - messages: the message id
  - statuses: message id + status
  - template updates: template id + event + timestamp
  - account and quality updates: entry id + field + timestamp

  Keys go to a pluggable `SeenStore` (in-memory default, Redis adapter) with a TTL. A store outage fails open: a duplicate reaches an idempotent handler rather than a real event being lost. That is configurable.
- **Status ordering.** A pure forward-only reducer (`sent < delivered < read`, with `failed` and `deleted` terminal) is exported. A late `sent` never regresses `read`. `deleted` is not a failure: the message was delivered and charged.
- **Acknowledge fast.** The router answers 200 once the signature is valid, even if a handler throws; handler errors go to an `onError` hook. Returning an error would make Meta redeliver the whole batch, including events that succeeded. Applications put heavy work on their own queue; an optional BullMQ adapter is provided.
- **Framework-free core.** The handler takes `{ method, query, headers, rawBody }` and returns `{ status, body }`. Adapters wrap it for Node `http`, Express, Fastify and Next.js route handlers.

### Consequences

- Good: redelivery in a different batch is still caught.
- Good: the simulator reuses the signing function, so local payloads pass the same verification as production.
- Bad: per-event keys mean the router must understand every webhook field. Unknown fields are dispatched without dedupe and flagged.
- Bad: answering 200 on handler failure means the application owns retries for its own errors.

## More information

- Meta: "Graph API › Webhooks › Getting started" (signature) and "WhatsApp › Webhooks" (payload reference).
- The app must also be subscribed to each business account (`subscribed_apps`) or nothing arrives. This is the most common setup failure, so the README covers it.
