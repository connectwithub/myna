# Architecture

Myna is a set of small TypeScript packages for building on the WhatsApp Cloud API, Meta's hosted WhatsApp Business Platform. Each package does one job, can be adopted alone, and depends only on the packages below it.

## Package map

```
                 ┌──────────────────────┐
                 │    @mynakit/mcp      │  MCP server: tools for agents and editors
                 └─────────┬────────────┘
                           │
                           ├──────────────────┐
                           ▼                  │
┌──────────────────┐ ┌──────────────────┐     │
│ @mynakit/        │ │ @mynakit/        │     │
│ campaigns        │ │ webhooks         │     │
│ BullMQ sender    │ │ router+simulator │     │
└────────┬─────────┘ └────────┬─────────┘     │
         │                    │               │
         └──────────┬─────────┴───────────────┘
                    ▼
        ┌──────────────────────────┐
        │   @mynakit/cloud-api     │  typed client, Zod schemas, error model,
        │   (+ /testing)           │  fake Graph API for tests
        └──────────────────────────┘
```

| Package | Responsibility | Runtime deps |
|---|---|---|
| `@mynakit/cloud-api` | HTTP client for the Graph API endpoints WhatsApp uses: messages (every outbound type and mark-as-read), media, message templates, and the phone number with its business profile. Zod schemas for every request, response and webhook payload, including Meta's error body (`MetaErrorResponseSchema`); the error taxonomy. `/testing` ships an in-process fake Graph API. | `zod` |
| `@mynakit/webhooks` | Framework-free webhook router: answers Meta's verification handshake, checks the signature over the raw bytes, splits payloads into typed events, claims a key per event so redeliveries are dropped, and dispatches to handlers. Two adapters: a Node `http` listener (which also serves Express) and a fetch handler (`Request` to `Response`). `@mynakit/webhooks/simulator` builds signed, realistic payloads for every event, turns sends to the fake Graph API into status webhooks, and replays recorded fixtures; the `myna-webhooks` CLI does the same from a shell. | `cloud-api` |
| `@mynakit/campaigns` | Send one approved template to a large audience from any number of instances: one BullMQ job per recipient with deterministic ids, a conditional claim on the recipient's record so each is accepted at most once per run attempt, retries and halts driven by Meta's error codes, pause/resume/cancel, per-number and per-tenant token buckets, progress, pricing and wallet hooks. On Redis it runs on `RedisCampaignStore` (Lua scripts), `BullMqCampaignQueue` and `RedisTokenBucket` (fails closed to an in-process bucket); `MemoryCampaignStore`, `MemoryCampaignQueue` and `MemoryTokenBucket` run the same logic in one process. Status webhooks come in through `applyStatus`, one line in a `@mynakit/webhooks` status handler, without depending on that package. | `cloud-api`, `bullmq`, `zod`; `ioredis` as a peer |
| `@mynakit/mcp` | Model Context Protocol server for one development number. Thirty tools, `doctor` and twenty-nine in five toolsets: sends for every message type and `mark_read`, media, templates, the phone number and its business profile, and the `simulate_*` tools that deliver signed webhooks to a local endpoint. Five `myna://` resources (phone number, business profile, templates, error codes, limits) and two prompts (`draft_template`, `diagnose_failed_send`). A dry run answers every tool from the fake Graph API in the same process. Served by the `myna-mcp` CLI over stdio or loopback Streamable HTTP, in both protocol eras, or embedded with `createMynaMcpServer`. | `cloud-api`, `webhooks`, `@modelcontextprotocol/server`, `@modelcontextprotocol/node`, `zod` |

No package depends on a web framework. The webhook router takes a raw body and headers and returns a status; two thin adapters wrap it, one for Node `http` (Express included) and one for fetch-style runtimes such as Next.js route handlers, Hono, Bun and Deno ([ADR 0006](adr/0006-webhook-router-and-dedupe.md)).

## The MCP server

`@mynakit/mcp` gives an agent or an editor one development number to work with, through one `CloudApiClient` and the webhook simulator, and never more than one number or token. Its safety does not rest on the model, the tool annotations or the client ([ADR 0008](adr/0008-mcp-safety-model.md)): every send names its recipient in `to` (a phone number) or `recipient` (a business-scoped user id), exactly one; an allow list of phone numbers and user ids, checked before any request, refuses everyone else and fails closed when it is set but empty, a sliding window caps sends per minute, and a send whose outcome is unknown comes back as `delivery_unknown` and is never resent. Secrets come from the environment only and are redacted from every result, error and log line. In a dry run the server starts the fake Graph API from `@mynakit/cloud-api/testing` in its own process, with four seeded templates, so every tool works with no Meta account and refuses exactly what a live server would. The simulator tools close the loop on the developer's own machine: `simulate_event` and `simulate_replay` deliver signed webhooks to a loopback endpoint, and `simulate_loop` turns the sends the fake accepted into `sent`, `delivered` and `read` webhooks, or into failures with a chosen code. Over HTTP each request gets its own SDK server over the shared client, fake and limits, and is answered with JSON.

## Data flow

**Outbound.** Application → `CloudApiClient` → validate with Zod → `GraphTransport` (auth header, version, timeout, retry) → `POST /{version}/{phone-number-id}/messages` → `SentMessage` (`id`, and `waId` or `userId`).

The message id (`wamid…`) is the key that ties everything later together.

**Inbound.** Meta → your HTTPS endpoint → `webhooks` router:

1. verify `X-Hub-Signature-256` over the raw bytes with the app secret
2. parse into a typed envelope; unknown fields pass through
3. split into events: message, status, template status, account and quality updates, flow completion
4. drop events already seen, keyed per event (not per body)
5. dispatch to handlers
6. answer 200

Heavy work belongs on a queue behind the handler; the router answers fast so Meta does not redeliver.

**Status lifecycle.** `sent → delivered → read`, with `failed` and `deleted` as terminal states. Webhooks arrive out of order and more than once, so status updates go through a forward-only reducer: a late `sent` never overwrites `read`.

**User identity.** Meta names a user by a business-scoped user id (BSUID) in the webhooks that name a user, and may leave out their phone number, so a user is not their phone number. Message, status and preference events carry `user`, whose `key` is the BSUID when Meta sent one and the phone number otherwise; store users under that key, with both ids next to it. A reply is addressed with `sendTargetOf(user)`: the phone number as `to` when it is known, which keeps it in Meta's 30-day window and so in later webhooks, else the BSUID as `recipient`. A send names exactly one of the two, because Meta given both silently sends to `to`. A user's BSUID changes with their phone number, and Meta reports that as a `message.system` event, which carries `identityChange` for the application to re-key from. See [ADR 0010](adr/0010-identify-users-by-business-scoped-user-id.md).

**Campaigns.** An audience is an async iterable with a `count()`. Each row names a phone number in `to` or a business-scoped user id in `recipient`, exactly one, and the default recipient key follows: the digits of the number, or the id whole. A run is claimed with one conditional write and stamped with a `runAttempt` that only goes up; a resume starts a new `pass` inside the attempt and reaches only recipients without a terminal outcome. Recipients become one BullMQ job each, added in batches with deterministic ids and a cap on outstanding work. Each send:

1. reads the run state; a halt, pause or cancel stops it before anything is sent
2. moves the recipient to `sending` with one conditional write
3. takes a token from the phone number's bucket (and the tenant's, when configured)
4. calls the client with retries off
5. classifies the outcome: retry, fail recipient, halt run, pause for a limit, or delivery unknown

A send whose outcome is uncertain leaves the recipient `unknown` and is never resent; every send carries callback data, so a later status webhook settles it. State lives in Redis (run with `noeviction`) or in memory for tests. The Redis token bucket fails closed to an in-process bucket when Redis is unreachable. Status webhooks feed progress counters through the same forward-only reducer.

## Error model

Every error is a `MynaError` with a `retryable` flag.

| Class | When | Retryable |
|---|---|---|
| `AuthError` | token invalid or expired, missing permission (190, 10, 0, 3, 131005, HTTP 401/403) | no |
| `RateLimitError` | throughput, pair, account or app limits (130429, 131056, 80007, 4) | yes, except long restrictions (131048, 133016) |
| `TemplateError` | template missing, paused, disabled, or parameters do not fit (132xxx) | no |
| `RecipientError` | this recipient cannot get this message now (131047 window, 131026 undeliverable, 131030 allow list, 131049 marketing limit, …) | no |
| `TransientError` | Meta-side trouble (1, 2, 131000, 131016, 133004, HTTP 5xx) | yes |
| `PermanentError` | invalid request or account problem (100, 33, 131008, 131042, …) | no |
| `NetworkError` | no answer from the Graph API: connection failed, timed out, or an intermediary returned a non-Meta response | only when the request was idempotent |
| `ValidationError` | input failed Zod validation; nothing was sent | no |
| `UnexpectedResponseError` | 2xx but the body lacks a field Myna needs | no |

The first six extend `MetaApiError`. Each carries Meta's `code`, `subcode`, `details` (`error_data.details`, often the only field that names the bad parameter) and `fbtraceId`.

`classifyMetaError()` is exported because `failed` status webhooks carry the same codes. One table serves the client, the webhook normaliser and the campaign sender. See [ADR 0003](adr/0003-error-taxonomy.md).

**Sends are never retried blindly.** Meta has no idempotency key for messages. A send is retried only when Meta answered with its own error object, which means it rejected the request. A dropped connection or a gateway error page is surfaced with `deliveryUnknown: true`.

## Where the simulator sits

Two test doubles cover the two directions of traffic:

- **Fake Graph API** (`@mynakit/cloud-api/testing`). Accepts sends over real HTTP and answers with Meta's envelopes and error shapes. It can inject failures (Meta error codes, gateway errors, dropped connections) and enforce a test-number allow list.
- **Webhook simulator** (`@mynakit/webhooks/simulator`). Generates signed payloads for every message type, status transitions, template status changes and flow completions. It posts them to your endpoint, as a library or from the CLI, and replays recorded fixtures.

Wired together, a send to the fake produces a `wamid`, and the simulator then emits `sent`, `delivered` and `read` (or `failed` with a chosen code) for that id. The webhooks and campaigns test suites run on this loop, so no Meta account is needed for CI.

## Testing strategy

- **Unit tests** for every public function. Untested public API is a bug.
- **End-to-end tests** over real HTTP against the fake Graph API.
- **Contract tests** against responses recorded from a real test number, scrubbed of ids and tokens, checked into `fixtures/`. They pin Myna's schemas to what Meta actually sends.
- **Live tests** (`*.live.test.ts`) run only with `pnpm test:live` and credentials in the environment. They are never part of CI.

## Versioning the Graph API

The client pins a default Graph API version (`DEFAULT_GRAPH_API_VERSION`) and accepts an override. Moving the default is a deliberate change with a changeset, done after the contract fixtures pass on the new version.

## Docs and releases

Each package README holds a sixty-second example and the narrative for that package, and the test suite runs those examples, so they stay true to the code. The API reference is generated: TypeDoc reads the four packages, `docs.yml` builds it on every push to `main`, and it is deployed to GitHub Pages once the repository is public ([ADR 0009](adr/0009-api-docs-and-release-process.md)). Releases are manual. The maintainer cuts a version locally with `pnpm changeset version`, and a manually dispatched `release.yml` publishes every package that has a new version, with provenance. [Releasing](releasing.md) has the steps.
