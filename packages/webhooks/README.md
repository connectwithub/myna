# @mynakit/webhooks

A framework-free router for the WhatsApp Cloud API's webhooks: it answers Meta's handshake, verifies the signature over the raw bytes, splits every payload into typed events, drops redeliveries per event and calls your handlers. A simulator in the same package builds signed, realistic payloads, turns sends to the fake Graph API into status webhooks and replays recorded traffic, so handlers are tested without a Meta account.

```bash
pnpm add @mynakit/webhooks @mynakit/cloud-api
```

Requires Node 22 or later. ESM only. The only runtime dependency is `@mynakit/cloud-api`.

## Sixty seconds

<!-- example: sixty-seconds -->
```ts
import { createServer } from 'node:http';
import { CloudApiClient } from '@mynakit/cloud-api';
import { sendTargetOf, toNodeListener, WebhookRouter } from '@mynakit/webhooks';

const wa = new CloudApiClient({
  accessToken: process.env.WHATSAPP_TOKEN!,
  phoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID!,
});

const router = new WebhookRouter({
  appSecret: process.env.MYNA_APP_SECRET!, // App settings > Basic in the Meta App Dashboard
  verifyToken: process.env.WHATSAPP_VERIFY_TOKEN!, // any string you choose
});

router.on('message.text', async (event) => {
  if (event.user === undefined) return;
  // The phone number when Meta shared it, otherwise the business-scoped user id; see Identity.
  await wa.messages.sendText({
    ...sendTargetOf(event.user),
    body: `You said: ${event.text}`,
    replyTo: event.messageId,
  });
});

const server = createServer(toNodeListener(router));
server.listen(Number(process.env.PORT ?? 3000));
```

Run it, put its port on a public HTTPS URL (a tunnel will do while you develop), and tell Meta about it. In the App Dashboard open WhatsApp, then Configuration, and under Webhook enter that URL as the callback URL and your verify token as the verify token. When you choose Verify and save, Meta sends `GET <url>?hub.mode=subscribe&hub.verify_token=…&hub.challenge=…`. The router compares the token in constant time and echoes the challenge back as plain text. Then subscribe to the `messages` field: it carries inbound messages and the status of everything you send. The template, account and phone number fields are subscribed the same way when you want those events.

One step the dashboard does not do for you: the app must also be subscribed to the WhatsApp Business Account, or the endpoint verifies fine and never receives anything. This is the usual reason for "no events".

```bash
curl -X POST "https://graph.facebook.com/v25.0/$WHATSAPP_BUSINESS_ACCOUNT_ID/subscribed_apps" \
  -H "Authorization: Bearer $WHATSAPP_TOKEN"
```

The router never sends anything itself: a handler replies through `CloudApiClient`, as above. The examples below use the `router` and `wa` from this one.

## Events

A payload from Meta can hold several entries, each with several changes, each with several items. The router splits it and dispatches one event per item, in document order. Every event has a `name`, which narrows its type.

| Event | Fires when | Fields it adds |
|---|---|---|
| `message.text` | a user sends text | `text` |
| `message.image` | a user sends an image | `mediaId`, `caption` |
| `message.video` | a user sends a video | `mediaId`, `caption` |
| `message.audio` | a user sends an audio file or a voice note | `mediaId`, `voice` |
| `message.document` | a user sends a document | `mediaId`, `caption`, `filename` |
| `message.sticker` | a user sends a sticker | `mediaId`, `animated` |
| `message.reaction` | a user reacts to a message, or removes the reaction | `targetMessageId`, `emoji` (`undefined` when removed) |
| `message.location` | a user shares a location | `latitude`, `longitude` |
| `message.contacts` | a user shares contact cards | none; the cards are in `event.message.contacts` |
| `message.button` | a user taps a template's quick-reply button | `payload`, `text` |
| `message.button_reply` | a user taps a reply button of an interactive message | `buttonId`, `title` |
| `message.list_reply` | a user chooses a row of a list message | `rowId`, `title`, `description` |
| `message.flow_reply` | a user completes a flow | `flowToken`, `response` (the parsed `response_json`) |
| `message.order` | a user sends a cart from a catalog | none; the order is in `event.message.order` |
| `message.system` | WhatsApp sends a system message, such as a number change | `identityChange` (the user's ids before and after a number change); the rest is in `event.message.system` |
| `message.edit` | a user edits a message | `originalMessageId` |
| `message.revoke` | a user deletes a message | `originalMessageId` |
| `message.unsupported` | a user sends a type the Cloud API cannot deliver | `errors`, `unsupportedType` |
| `message.unknown` | a message `type`, interactive type or flow name Myna does not model | `type` |
| `status.sent` | Meta accepted the message for delivery | the status fields |
| `status.delivered` | the message reached the recipient's device | the status fields |
| `status.read` | the recipient read it | the status fields |
| `status.played` | the recipient played a voice message | the status fields |
| `status.failed` | the message could not be delivered | the status fields; `errors` is non-empty when Meta sent errors |
| `status.deleted` | the sender deleted a delivered message | the status fields |
| `status.unknown` | a status value Myna does not model | the status fields |
| `platform.error` | Meta reports a system, app or account error (`value.errors`) | `error` |
| `template.status` | a template was approved, rejected, paused and so on | `templateId`, `templateName`, `language`, `event`, `reason` |
| `template.quality` | a template's quality score changed | `templateId`, `previousScore`, `newScore` |
| `template.category` | a template's category is about to change, or has | `templateId`, `newCategory`, `previousCategory`, `correctCategory`, `effectiveAt` |
| `account.update` | something happened to the business account | `event` |
| `phone_number.quality` | a phone number's messaging limit or throughput changed | `event` |
| `phone_number.name` | Meta decided on a display name request | `decision`, `requestedName` |
| `phone_number.username` | a business number's username was approved, reserved or deleted | `username` (`undefined` when deleted), `status`, `context` |
| `change.unknown` | any field Myna does not type, or a `messages` change with nothing in it | `value` |
| `user.preference` | a user stopped or resumed marketing messages | `waId`, `userId`, `user`, `category`, `preference` |

`WEBHOOK_EVENT_NAMES` lists every name in this order.

Every event carries:

- `name`, and `key`, the deduplication key (`undefined` for events that are never deduplicated).
- `field`, Meta's change field, and `wabaId`, the business account id.
- `phoneNumberId` and `displayPhoneNumber`, from the change's `metadata`, when the change has one. Template, account and phone number updates carry no metadata, so these are `undefined` there.
- `occurredAt`, a `Date`: the item's own timestamp for messages, statuses and preference changes, otherwise `entry.time`. It is `undefined` when Meta sent none.

A message event adds `messageId`, `from` (digits, no plus sign), `fromUserId` (the business-scoped user id), `contact` (the `value.contacts` entry whose `wa_id` equals `from` or whose `user_id` equals `fromUserId`, else the only entry unless its `user_id` names someone else, else `undefined`), `user` (the sender, business-scoped user id first), `replyTo` (`context.id`), `referral` (the Click to WhatsApp ad the message came from, on any message type) and `message`, the wire object with unknown fields kept. A status event adds `messageId`, `recipientId`, `recipientUserId`, `contact`, `user` (the recipient; `undefined` for a group), `status`, `callbackData` (what the message was sent with), `pricing`, `conversation`, `errors` and `update`. Meta sends `pricing` on `sent` and on one of `delivered` and `read`, and from Graph API v24.0 leaves `conversation` out except inside a free entry point window. Errors on `status.failed`, `message.unsupported` and `platform.error` are classified with `classifyMetaError`, so each has Meta's `code`, `title`, `message` and `details` next to a `category` and `retryable`. Every other event adds `update`, the wire value. Template ids are strings, although Meta sends a number.

`on()` takes an exact name, a group (the part of a name before the dot: `message`, `status`, `platform`, `template`, `account`, `phone_number`, `change` or `user`) or `'*'` for everything. An event reaches every handler that matches it, in the order they were registered. `on()` returns a function that removes the handler.

<!-- example: events -->
```ts
import { type EventFor } from '@mynakit/webhooks';

// An exact name: the event is typed for it, so `mediaId` exists here and `text` does not.
router.on('message.image', (event) => {
  console.log('image', event.mediaId, event.caption ?? 'no caption');
});

// A group takes every event of its kind. Narrow on `name` to reach one kind's own fields.
router.on('message', (event) => {
  if (event.name === 'message.location') console.log('location', event.latitude, event.longitude);
  if (event.name === 'message.reaction') console.log('reaction', event.emoji ?? 'removed');
});

// EventFor<…> names the event type of a selector, for handlers kept in functions of their own.
function logFailure(event: EventFor<'status.failed'>) {
  for (const error of event.errors) {
    console.log('failed', error.code, error.category, error.retryable);
  }
}
router.on('status.failed', logFailure);

// '*' sees every event. Call stopLogging() to remove the handler again.
const stopLogging = router.on('*', (event) => {
  console.log(event.name, event.key ?? 'no key');
});
```

An item that fails its schema (a message without an `id`, say) produces no event and one issue; the rest of the payload still produces its events. The router reports the issues to `onError` with `phase: 'parse'`. `toWebhookEvents(payload)` does the splitting on its own and returns `{ events, issues }`, each issue with its path from the payload's root. It never throws, so it is also the way to look at a payload in a test or a worker.

Media events carry `mediaId`, and handlers are where to fetch the file. Meta's download URL lives for about five minutes, so download promptly, or in a job queued right away. `wa.media.download(event.mediaId)` fetches a fresh URL, sends the token only to Meta's hosts and checks the bytes against the SHA-256 Meta reported:

<!-- example: media -->
```ts
import { writeFile } from 'node:fs/promises';

router.on('message.image', async (event) => {
  const { bytes, mimeType } = await wa.media.download(event.mediaId);
  await writeFile(`./inbox/${event.messageId}`, bytes);
  console.log('saved', mimeType, bytes.byteLength);
});
```

### Identity

Since April 2026 Meta names every WhatsApp user in a webhook by a business-scoped user id (`user_id`, such as `US.4821093716550274`), unique to the pair of that user and your business portfolio, and it may leave the phone number out. A user who has adopted a username keeps their number to themselves, unless your business number has messaged or called that number, or received a message or call from it, in the last 30 days (counted per business number), or the number is in your business's contact book. A number that was in a webhook last week can be missing from one today.

So a user is no longer a phone number. Every message, status and preference event carries `user`, a `UserIdentity`: `userId`, `parentUserId` (when your business has parent ids enabled), `phone`, `username` and `profileName`, each `undefined` when Meta left it out, and `key`, which is the business-scoped user id when Meta sent one and the phone number otherwise. Store your users under `user.key`, and keep both ids in the record. Each id comes from the item and, when the item leaves it out, from its `contacts` entry; `user` is `undefined` only when Meta named the user by neither. The fields the ids came from (`from`, `fromUserId`, `recipientId`, `recipientUserId`, `waId`) stay on the event. Status events for a group have no `user`: the recipient is the group, not a person.

The two ids meet in one place. A send to a phone number returns only the phone number, and the first `sent` status of that message carries both: link them there. Statuses carry `recipientUserId` whichever way the message was sent (a `failed` status of a send to a phone number is the exception), and `recipientId` only when Meta can share the number.

`sendTargetOf(event.user)` answers anyone. It returns `{ to: phone }` when the phone number is known and `{ recipient: userId }` when it is not, ready to spread into any `wa.messages.send*` call. The phone number goes first on purpose: sending to it keeps the number inside Meta's 30-day window, so later webhooks keep carrying it.

A user who changes their phone number gets a new business-scoped user id. Meta reports it as a `message.system` event, and `event.identityChange` holds the `type` (`user_changed_number`, or `user_changed_user_id` when Meta can report only the new id) and the user's `previous` and `current` ids. Move whatever you keyed on `previous` to `current`, and do not re-key from `event.user`: on that message it may still name the user as they were before. For `user_changed_user_id` the new number is usually not shared, so `current.phone` is `undefined`.

<!-- example: identity -->
```ts
import { sendTargetOf, type UserIdentity } from '@mynakit/webhooks';

// Customers by `user.key`: the business-scoped user id when Meta sent one, else the phone number.
const customers = new Map<string, UserIdentity>();

router.on('message.text', async (event) => {
  if (event.user === undefined) return;
  customers.set(event.user.key, event.user);
  console.log('customer', event.user.key, event.user.phone ?? 'no phone number');
  await wa.messages.sendText({ ...sendTargetOf(event.user), body: 'Hello' });
});

router.on('message.system', (event) => {
  const change = event.identityChange;
  if (change === undefined) return;
  const before = change.previous.userId ?? change.previous.phone;
  const after = change.current.userId ?? change.current.phone;
  const customer = before === undefined ? undefined : customers.get(before);
  if (before === undefined || after === undefined || customer === undefined) return;
  customers.delete(before);
  customers.set(after, { ...customer, ...change.current, key: after });
  console.log('moved', before, 'to', after);
});
```

Deduplication does not depend on the number: message and status keys use Meta's message ids, and a preference change is keyed by the user id, or by the number when Meta sent no user id.

## Deduplication

Meta delivers at least once. If a request is not answered with a 200 it retries, with decreasing frequency, for up to seven days, and Meta warns that retries produce duplicates, sometimes inside a different batch. So the router deduplicates per event, not per body: the keys below come from Meta's own identifiers, and a message that arrives again in another payload is still dropped.

| Event | Key |
|---|---|
| `message.*` | `message:{id}` |
| `status.*` | `status:{id}:{status}` |
| `template.status` | `template.status:{templateId}:{event}:{time}` |
| `template.quality` | `template.quality:{templateId}:{newScore}:{time}` |
| `template.category` | `template.category:{templateId}:{newCategory}:{time}` |
| `account.update` | `account.update:{wabaId}:{event}:{time}` |
| `phone_number.quality` | `phone_number.quality:{wabaId}:{displayPhoneNumber}:{event}:{time}` |
| `phone_number.name` | `phone_number.name:{wabaId}:{displayPhoneNumber}:{decision}:{time}` |
| `phone_number.username` | `phone_number.username:{wabaId}:{displayPhoneNumber}:{status}:{username}:{time}` |
| `user.preference` | `user.preference:{userId}:{category}:{preference}:{timestamp}`, where `{userId}` is the item's or its contact's, and `{waId}` takes its place when there is neither |
| `platform.error`, `change.unknown` | none: dispatched on every delivery |

`{time}` is `entry.time` (empty when Meta sent none). It keeps a genuine repeat, a template approved, paused and approved again, from being dropped as a duplicate; if Meta re-stamps a redelivery, the duplicate reaches your handler, which is the safe direction. Two events with the same key in one payload dispatch once.

Keys are claimed before the response and before any handler runs. A claimed key is never handed out again within its TTL, so a redelivery does not retry a handler that failed or is still running. Handlers own their retries, and should be idempotent anyway.

The store is an interface of two calls. `claim(key, ttlSeconds)` resolves `true` the first time a key is seen within its TTL and `false` after that; `release(key)` forgets a key. The default is a `MemoryDedupeStore`: constant work per claim, expiry on read, the oldest key evicted at `maxEntries` (100 000 by default), and per process. With more than one instance, or a serverless runtime that starts a fresh process per request, give the router a shared store with a TTL of up to seven days (`dedupeTtlSeconds`), the longest Meta retries. The two calls map onto `SET key 1 NX EX ttl` and `DEL`, so a Redis store is a few lines:

<!-- example: deduplication -->
```ts
import { type DedupeStore, WebhookRouter } from '@mynakit/webhooks';

/** The two commands of a Redis client that the store needs. */
interface RedisLike {
  set(key: string, value: string, expiry: 'EX', seconds: number, mode: 'NX'): Promise<'OK' | null>;
  del(key: string): Promise<unknown>;
}

class RedisDedupeStore implements DedupeStore {
  private readonly redis: RedisLike;

  constructor(redis: RedisLike) {
    this.redis = redis;
  }

  async claim(key: string, ttlSeconds: number): Promise<boolean> {
    // SET key 1 NX EX ttl: only the first caller within the TTL gets 'OK'.
    return (await this.redis.set(`webhook:${key}`, '1', 'EX', ttlSeconds, 'NX')) === 'OK';
  }

  async release(key: string): Promise<void> {
    await this.redis.del(`webhook:${key}`);
  }
}

// A client such as ioredis has both calls. A Map stands in for it so this example runs on its own.
const entries = new Map<string, string>();
const redis: RedisLike = {
  set: async (key, value) => {
    if (entries.has(key)) return null;
    entries.set(key, value);
    return 'OK';
  },
  del: async (key) => entries.delete(key),
};

const router = new WebhookRouter({
  appSecret: process.env.MYNA_APP_SECRET!,
  verifyToken: process.env.WHATSAPP_VERIFY_TOKEN!,
  dedupe: new RedisDedupeStore(redis),
  dedupeTtlSeconds: 7 * 24 * 60 * 60, // Meta retries for up to seven days
  dedupeFailure: 'closed', // store down: answer 503 and let Meta redeliver
});

router.on('message.text', (event) => {
  console.log('handling', event.messageId);
});
```

`dedupeFailure` says what a failing store does. `'open'` (the default) treats every event of that request as new and reports the failure to `onError` with `phase: 'dedupe'`: a duplicate reaching an idempotent handler is better than a lost event. `'closed'` releases the keys it claimed in that request, as far as the store lets it, and answers 503, so Meta redelivers once the store is back. `dedupe: false` turns deduplication off, which suits tests that send the same payload twice.

## Dispatch

After the signature and the claims, the router dispatches in one of two modes, set with `dispatch`.

- **`'await'`** (the default). Handlers run in document order, one call at a time. The response goes out when they have all finished or when `dispatchBudgetMs` (3 000 ms) runs out, whichever comes first. If the budget runs out, the `AbortSignal` that the handler call in flight received is aborted, `onError` gets `phase: 'timeout'`, and the rest of the payload keeps dispatching after the response. That call is reported once: whatever it rejects with afterwards, such as the `AbortError` of a timer it passed the signal to, is ignored.
- **`'background'`**. The response goes out first and the handlers run after it, in the same order. This suits a long-running server that wants its 200 out first.

Await is the default because serverless runtimes may freeze or stop a function once it has answered, so work started after the response can vanish, and because it gives back-pressure: Meta's concurrent deliveries bound your concurrent handler work. Meta publishes no timeout for WhatsApp webhooks, but it redelivers slow answers and can disable a subscription that keeps failing, so the wait is bounded. Three seconds is far more than a handler that only enqueues needs and well under common proxy and serverless limits. Keys are claimed before the response in both modes.

Every handler gets `(event, { signal })`. Pass the signal on to whatever the handler awaits, so an abandoned call stops:

<!-- example: dispatch -->
```ts
import { setTimeout as sleep } from 'node:timers/promises';
import { WebhookRouter } from '@mynakit/webhooks';

const router = new WebhookRouter({
  appSecret: process.env.MYNA_APP_SECRET!,
  verifyToken: process.env.WHATSAPP_VERIFY_TOKEN!,
  dispatch: 'await', // the default; 'background' answers first
  dispatchBudgetMs: 200, // the default is 3 000
  onError(error, { phase, event }) {
    // phase: signature, parse, dedupe, handler, timeout, adapter or internal
    const reason = error instanceof Error ? error.message : String(error);
    console.error(`${phase} ${event?.name ?? '-'}: ${reason}`);
  },
});

router.on('message.text', async (event, { signal }) => {
  await sleep(5_000, undefined, { signal }); // stands in for a call that takes too long
  console.log('finished', event.messageId);
});
```

### The answer is always 200

Once the signature is valid, the answer is 200 with an empty body, whatever parsing and the handlers do. A handler that throws, a body that is not JSON and an item that fails its schema all go to `onError`; the remaining handlers and events still run. Meta retries a non-200 for up to seven days and can disable a subscription that keeps failing, so application errors must never turn into one. The one exception is a store failure with `dedupeFailure: 'closed'`, which answers 503 on purpose. An `onError` that throws or rejects is ignored.

| Request | Answer |
|---|---|
| GET with mode `subscribe`, the right token and a challenge of at most 256 characters | 200, the challenge as `text/plain` |
| GET with a wrong mode or token | 403 |
| GET with a missing or longer challenge | 400 |
| POST over `maxBodyBytes` | 413 |
| POST with a missing, malformed or wrong signature | 401 |
| POST with a valid signature | 200, empty body |
| the same, with `dedupeFailure: 'closed'` and a failing store | 503, so Meta redelivers |
| any other method | 405, `allow: GET, POST` |
| an unexpected failure before the signature is known to be valid | 500 |

The other side of the 200 is that a claimed key is not retried: a handler that fails after Meta got its answer will not be run again by a redelivery. Work that must not be lost belongs on a queue. A handler that only enqueues finishes in milliseconds, and the queue retries on its own terms. `router.dispatch(payload)` is the other half: it splits, deduplicates and dispatches a payload that has already been verified and parsed, with no signature check and no budget, so a worker can run the handlers. The web process verifies the signature and queues the body; because the claims happen in `dispatch()`, a redelivery that was queued twice still runs once, as long as the workers share a store. With `dedupeFailure: 'closed'` and a failing store, `dispatch()` rejects with the store's error and runs no handler, so the queue can retry the job.

<!-- example: queue -->
```ts
import { toFetchHandler, verifySignature, WebhookRouter } from '@mynakit/webhooks';

const secret = process.env.MYNA_APP_SECRET!;
const router = new WebhookRouter({
  appSecret: secret,
  verifyToken: process.env.WHATSAPP_VERIFY_TOKEN!,
});

// The real work lives in the handlers, and runs in the worker.
router.on('message.text', async (event) => {
  console.log('worker handles', event.messageId);
});

const queue: string[] = []; // BullMQ, SQS or whatever you already run

// Web process: the router answers the handshake; a POST is verified, queued and answered.
export const GET = toFetchHandler(router);

export async function POST(request: Request): Promise<Response> {
  if (Number(request.headers.get('content-length') ?? 0) > router.maxBodyBytes) {
    return new Response(null, { status: 413 });
  }
  const body = new Uint8Array(await request.arrayBuffer());
  const check = verifySignature(body, request.headers.get('x-hub-signature-256') ?? undefined, secret);
  if (!check.ok) return new Response(null, { status: 401 });
  queue.push(new TextDecoder().decode(body));
  return new Response(null, { status: 200 });
}

// Worker: split, deduplicate against the shared store, dispatch.
export async function work(): Promise<void> {
  for (let job = queue.shift(); job !== undefined; job = queue.shift()) {
    await router.dispatch(JSON.parse(job));
  }
}
```

A router that stays in front of the work can also just enqueue from its handlers, for instance `queue.add('reply', { messageId: event.messageId, from: event.from })`. If such a receiving router hands whole payloads to a worker that calls `router.dispatch()`, run it with `dedupe: false` or with a store of its own: it claims every key before its handlers run, so a worker that shares its store finds every event already claimed and dispatches nothing but duplicates.

Ordering is yours to provide when it matters. The events of one payload reach handlers in document order. Across payloads there is no guarantee: Meta sends unordered, and concurrent requests interleave. A status can even arrive before `send` has resolved, so record the outbound message before sending, or reconcile by `callbackData` (see Status tracking). Per-contact ordering belongs in your queue, keyed by `from` or `recipientId` (`fromUserId` or `recipientUserId` when Meta leaves the number out).

## Adapters

The router itself takes a request and returns a response: `router.handle({ method, url, headers, rawBody })` resolves `{ status, headers, body }` and never rejects, which is all an adapter for any other runtime needs. Two adapters ship, and both stop reading at `maxBodyBytes`, answering 413 without buffering the excess.

### Node `http`

`toNodeListener(router)` returns a `(req, res) => void` listener for `node:http`. It reads the raw body itself and can be mounted on any path:

<!-- example: node-listener -->
```ts
import { createServer } from 'node:http';
import { toNodeListener, WebhookRouter } from '@mynakit/webhooks';

const router = new WebhookRouter({
  appSecret: process.env.MYNA_APP_SECRET!,
  verifyToken: process.env.WHATSAPP_VERIFY_TOKEN!,
});

router.on('message.text', (event) => {
  console.log(event.from, event.text);
});

const webhook = toNodeListener(router);
const server = createServer((req, res) => {
  const { pathname } = new URL(req.url ?? '/', 'http://localhost');
  if (pathname === '/webhook') {
    webhook(req, res);
  } else {
    res.writeHead(404).end();
  }
});
server.listen(Number(process.env.PORT ?? 3000));
```

Express passes its own `req` and `res`, which are Node's, to the same listener. The one thing to get right is the body: the signature covers the bytes Meta sent, so the route must receive them unparsed. `express.raw()` leaves a `Buffer` in `req.body`, and the listener verifies that buffer. A body that some other middleware has parsed into an object or a string cannot be verified, because its bytes are gone: the listener answers 500 and reports `phase: 'adapter'` to `onError`, naming the raw-body requirement. So register `express.raw()` on this route, not `express.json()` for the whole app.

<!-- recipe: express -->
```ts
import express from 'express';
import { toNodeListener, WebhookRouter } from '@mynakit/webhooks';

const router = new WebhookRouter({
  appSecret: process.env.MYNA_APP_SECRET!,
  verifyToken: process.env.WHATSAPP_VERIFY_TOKEN!,
});
router.on('message.text', (event) => {
  console.log(event.from, event.text);
});

const webhook = toNodeListener(router);
const app = express();

// Meta verifies the callback URL with a GET: there is no body to read.
app.get('/webhook', webhook);
// The bytes exactly as received. express.raw() stops at 100 kB unless told otherwise, far
// below Meta's batches of up to 3 MB, so raise its limit to the router's cap (4 MiB, '4mb').
// Express then answers 413 itself above it.
app.post('/webhook', express.raw({ type: 'application/json', limit: router.maxBodyBytes }), webhook);

app.listen(3000);
```

### Fetch handler

`toFetchHandler(router)` takes a `Request` and resolves a `Response`, so it serves anything built on them. It checks `content-length` against the cap before reading, and stops a streamed body at the cap. In a Next.js route handler, with the Node.js runtime because the signature check needs `node:crypto`:

<!-- example: fetch-handler -->
```ts
// app/api/whatsapp/route.ts
import { toFetchHandler, WebhookRouter } from '@mynakit/webhooks';

export const runtime = 'nodejs';

const router = new WebhookRouter({
  appSecret: process.env.MYNA_APP_SECRET!,
  verifyToken: process.env.WHATSAPP_VERIFY_TOKEN!,
});

router.on('message.text', (event) => {
  console.log(event.from, event.text);
});

const handler = toFetchHandler(router);
export const GET = handler;
export const POST = handler;
```

In Hono it is `app.all('/webhook', (c) => handler(c.req.raw))`, in Bun `Bun.serve({ fetch: handler })` and in Deno `Deno.serve(handler)`. The handler needs `node:crypto`, so it runs on Node, Bun and Deno, and not on an edge runtime that lacks it.

### Fastify

Fastify parses JSON before a route sees it, so register a content-type parser that hands over the bytes as received, in a plugin of its own so the rest of the app keeps Fastify's JSON parser. Fastify has read the request stream by then, so the recipe puts the buffer where the listener looks for a pre-read body, and has the listener write the response.

<!-- recipe: fastify -->
```ts
import Fastify from 'fastify';
import { toNodeListener, WebhookRouter } from '@mynakit/webhooks';

const router = new WebhookRouter({
  appSecret: process.env.MYNA_APP_SECRET!,
  verifyToken: process.env.WHATSAPP_VERIFY_TOKEN!,
});
router.on('message.text', (event) => {
  console.log(event.from, event.text);
});

const webhook = toNodeListener(router);
const app = Fastify({ bodyLimit: router.maxBodyBytes });

await app.register(async (scope) => {
  // The body exactly as received, as a Buffer.
  scope.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_request, body, done) => {
    done(null, body);
  });
  scope.route({
    method: ['GET', 'POST'],
    url: '/webhook',
    handler: (request, reply) => {
      reply.hijack(); // the listener writes the response itself
      webhook(Object.assign(request.raw, { body: request.body }), reply.raw);
    },
  });
});

await app.listen({ port: 3000 });
```

## Status tracking

Statuses arrive unordered and more than once: a `read` can beat a `delivered`, and a late `sent` can turn up after both. `nextStatus(current, incoming)` folds one status into the one you hold. A status moves only forward, `sent` then `delivered` then `read` then `played`, so a late `sent` never overwrites `read`. `failed` and `deleted` are taken from any earlier status and nothing leaves them; between the two, the first one wins. An incoming value Myna does not know leaves the current status as it is. The function is pure, so folding the same statuses in any order gives the same result, except for that `failed` and `deleted` tie. `isTerminalStatus(status)` is true for `failed` and `deleted`.

`played` is the first play of a voice message, and ranks above `read` because playing implies the chat was open. `deleted` means the sender deleted a delivered message. It is not a failure: the message was delivered and charged. Meta's current status reference lists `played` and no longer lists `deleted`; Myna keeps both.

A status can arrive before `sendText` has resolved, so key your records by something you know before you send. `callbackData` is that: the value a message is sent with comes back on every status of that message.

<!-- example: status-tracking -->
```ts
import { type DeliveryStatus } from '@mynakit/cloud-api';
import { isTerminalStatus, nextStatus } from '@mynakit/webhooks';

// Where each message has got to. A database row in a real application.
const progress = new Map<string, DeliveryStatus>();

router.on('status', (event) => {
  // callbackData is your own reference, known before the send; the wamid is not.
  const ref = event.callbackData ?? event.messageId;
  const current = progress.get(ref);
  const next = nextStatus(current, event.status);
  if (next === undefined || next === current) return; // stale, repeated or unknown
  progress.set(ref, next);
  console.log(ref, next, isTerminalStatus(next) ? 'final' : 'in progress');
});

await wa.messages.sendText({
  to: '15551234567',
  body: 'Your order has shipped',
  callbackData: 'order-4521',
});
```

## Security

- **Raw bytes.** `X-Hub-Signature-256` is `sha256=` followed by the HMAC-SHA256 of the exact request body, keyed with the app secret (not the verify token). The router takes the body as a `Uint8Array`, never a string or a parsed object, and never re-serialises it: a body that was parsed and written back out has different whitespace and escapes, and fails. The text is decoded as UTF-8 only after the signature is verified. The header must appear exactly once, in the form `sha256=` and 64 hex digits.
- **Constant time.** The digest is compared with `timingSafeEqual` against the HMAC under every configured secret, with no early exit, so the time taken does not show which secret matched. The handshake compares the verify token by hashing both sides with SHA-256 and comparing the hashes in constant time, so the comparison does not reveal the token's length either.
- **A missing, malformed or wrong signature gets 401,** and nothing is decoded, parsed, claimed or dispatched. `onError` is told with a `WebhookSignatureError` whose `reason` is `missing`, `malformed` or `mismatch`, and `phase: 'signature'`.
- **Body cap.** `maxBodyBytes` (4 MiB by default; Meta documents payloads of up to 3 MB) is checked before the HMAC, so an oversized body is refused before any hashing. Adapters stop reading at the cap and do not buffer the excess.
- **Secret rotation.** `appSecret` takes one secret, or two while you roll one over. A payload signed with either passes, and a third secret gets 401. The constructor throws for none, for three or more, and for an empty one, as it does for an empty `verifyToken`.
- **Never log bodies.** Nothing in this package logs, stores or attaches to an error a body, the signature header, an app secret or the verify token. The default `onError` writes one line with the phase, the event name and the error message: no event content, and not the key either, since a `user.preference` key holds the user's business-scoped user id, or their phone number when Meta sent no user id. Keep your own handlers and `onError` to the same standard: a webhook body is a customer's message.

<!-- example: rotation -->
```ts
import { WebhookRouter } from '@mynakit/webhooks';

const router = new WebhookRouter({
  // The new secret first, the old one until Meta signs with the new one everywhere.
  appSecret: [process.env.MYNA_APP_SECRET!, process.env.MYNA_APP_SECRET_PREVIOUS!],
  verifyToken: process.env.WHATSAPP_VERIFY_TOKEN!,
});

router.on('message.text', (event) => {
  console.log('accepted', event.messageId);
});
```

`computeSignature(body, secret)` and `verifySignature(body, header, secrets)` are exported for the edge that does its own HTTP handling, as the queue example does. mTLS and allow-listing Meta's addresses are deployment concerns; the signature is the check.

## Options

| Option | Default | |
|---|---|---|
| `appSecret` | required | the app secret, or two of them during a rotation |
| `verifyToken` | required | the token set in the app's webhook configuration |
| `dedupe` | `new MemoryDedupeStore()` | a `DedupeStore`, or `false` to turn deduplication off |
| `dedupeTtlSeconds` | `86400` | how long a claimed key blocks a redelivery |
| `dedupeFailure` | `'open'` | `'open'` dispatches and reports; `'closed'` answers 503 |
| `dispatch` | `'await'` | `'await'` or `'background'` |
| `dispatchBudgetMs` | `3000` | applies to `'await'` only |
| `maxBodyBytes` | `4194304` | readable as `router.maxBodyBytes` |
| `onError` | one line to `console.error`: phase, event name, error message | `(error, context) => void \| Promise<void>`; `context` is `{ phase, event?, issues? }` |

`WEBHOOK_DEFAULTS` holds the numbers. `new MemoryDedupeStore({ maxEntries, now })` takes the size and an injectable clock.

## Simulator

`@mynakit/webhooks/simulator` builds the payloads Meta would send, signs them, delivers them, and closes the loop with the fake Graph API from `@mynakit/cloud-api/testing`. It is deterministic: ids come from a per-simulator counter with the `wamid.` prefix, time comes from `now()`, a message's statuses are one second apart, and nothing is random. Its defaults line up with the fake's, so a send to the fake and the webhooks built for it name the same phone number and account.

<!-- example: simulator-deliver -->
```ts
import { once } from 'node:events';
import { createServer } from 'node:http';
import { toNodeListener, WebhookRouter } from '@mynakit/webhooks';
import { WebhookSimulator } from '@mynakit/webhooks/simulator';

const router = new WebhookRouter({
  appSecret: process.env.MYNA_APP_SECRET!,
  verifyToken: process.env.WHATSAPP_VERIFY_TOKEN!,
});
router.on('message.text', (event) => console.log(event.from, 'says', event.text));
router.on('status.failed', (event) => console.log('failed:', event.errors[0]?.category));

const sim = new WebhookSimulator({ appSecret: process.env.MYNA_APP_SECRET! });

// In process, straight into the router: no sockets.
const hello = await sim.deliver(router, sim.build('message.text', { body: 'Hello' }));
console.log(hello.status); // 200

// Every builder takes the fields its event adds.
await sim.deliver(router, sim.build('status.failed', { code: 131047 }));

// A wrong signature is refused, and no handler runs.
const forged = await sim.deliver(router, sim.build('message.text'), { appSecret: 'not-the-secret' });
console.log(forged.status); // 401

// Or over HTTP to a running server: loopback only, unless allowRemote is set.
const port = Number(process.env.PORT ?? 3000);
const server = createServer(toNodeListener(router)).listen(port);
await once(server, 'listening');
const remote = await sim.deliver(`http://127.0.0.1:${port}/`, sim.build('message.text', { body: 'Over HTTP' }));
console.log(remote.status); // 200
server.close();
```

`build(name, input?)` exists for every name in `WEBHOOK_EVENT_NAMES`. Every input is optional and overrides a realistic default, and every field an event adds in the table above can be set through it. Message inputs also share `id`, `from`, `fromUserId`, `parentUserId`, `profileName`, `timestamp`, `replyTo`, `referral` and `forwarded`; status inputs share `messageId`, `recipientId`, `recipientUserId`, `parentUserId`, `callbackData`, `pricing` and `conversation`. `referral: true` adds a sample Click to WhatsApp ad referral to any message. `request(payload)` returns the signed `WebhookRequest` for `router.handle()`, or for building a request of your framework's own, and `sign(body)` is the signature header's value.

`batch([a, b, c])` joins payloads into one body whose events dispatch in that order, as Meta's batches do. It merges two changes into one only when they list the same contacts, so statuses to different recipients stay separate changes of the body.

Payloads name users the way Meta's do now, by business-scoped user id (see Identity). A user named by a phone number also gets a sample business-scoped user id derived from that number (`US.` and 20 digits, so each number has its own): `from_user_id` on a message, `recipient_user_id` on a status, `user_id` on a preference change, and `user_id` on the contact that lists the user. A `sent`, `delivered` or `read` status lists the recipient in `contacts` with the simulator's `profileName`; the other statuses list none, and nor does a `message.system`. Three inputs change the shape:

- A `null` phone number builds a user Meta names by user id alone: `from: null` for a message, `recipientId: null` for a status, `waId: null` for a preference change. The id is derived from the simulator's `user`, or is the one you pass as `fromUserId`, `recipientUserId` or `userId`. Both being `null` throws, since Meta always names a user by one of them.
- A `null` user id builds the phone-number-only shape Meta sent before business-scoped user ids: `fromUserId: null`, `recipientUserId: null` or `userId: null`.
- `parentUserId` adds a parent business-scoped user id (`from_parent_user_id`, `recipient_parent_user_id`, `parent_user_id`, and `parent_user_id` on the contact), as for a business with parent ids enabled. `username` adds `profile.username` to the contact of a message, of a `delivered` or `read` status (Meta leaves usernames out of `sent`) and of a preference change.

`message.system` takes `systemType`: `user_changed_number` (the default) moves the sender to a new phone number, sent as `wa_id`, and `user_changed_user_id` reports only the new business-scoped user id, as Meta does when it cannot share the new number. Both give the sender a new sample `user_id` with the old one as `previous_user_id` (and, when you give `parentUserId`, a new `parent_user_id` with the old one as `previous_parent_user_id`). Pass `system` to send the object as you write it instead. `phone_number.username` takes `username`, `status` (`approved` by default, `reserved` or `deleted`) and `context`; `username` is left out when the status is `deleted`, as Meta does.

`deliver(target, payload, options?)` takes a router, or a URL as a string or a `URL`. Its options are `signature` (a value to send instead of the computed one, or `null` to send none), `appSecret` (to sign with another secret) and `headers`. Over HTTP the simulator POSTs `application/json` with `X-Hub-Signature-256`, and adds `x-myna-simulator: 1`, a marker your own infrastructure can use to tell test traffic from Meta's. The router ignores it and never skips verification because of it. The simulator delivers only to loopback hosts (`localhost`, `127.0.0.0/8`, `::1`) unless `allowRemote` is set, so it cannot be pointed at a production endpoint by accident, and it never forwards anything it receives.

| Option | Default | |
|---|---|---|
| `appSecret` | required | the secret payloads are signed with: the router's |
| `phoneNumberId` | `100000000000001` | the fake Graph API's default |
| `businessAccountId` | `200000000000001` | the fake's default; goes in `entry.id` |
| `displayPhoneNumber` | `15550000000` | digits only, as webhooks carry it |
| `user` | `15550001111` | the default sender of messages and recipient of statuses |
| `profileName` | `Test User` | |
| `now` | `() => new Date()` | the clock for timestamps |
| `escapeNonAscii` | `true` | write every non-ASCII character as a lowercase `\uXXXX` escape before signing |
| `allowRemote` | `false` | allow HTTP delivery to a host that is not loopback |

`SIMULATOR_DEFAULTS` holds every default except `appSecret`. `escapeNonAscii` is on because Graph webhooks have historically been written that way, and it catches verifiers that parse the body and write it back out. Turn it off to sign raw UTF-8.

### The status loop

`loop(graph, target, options?)` watches the sends a fake Graph API accepts and turns each one into status webhooks for the target. `flush()` delivers the statuses of every send accepted since the last flush, each after the previous one for that message. By default a message gets `sent`, `delivered` and `read`. Each status echoes the send's `to` as `recipient_id`, with the recipient's sample business-scoped user id as `recipient_user_id` (a `failed` status of a send to a phone number has none, as Meta sends), and its `callbackData` as `biz_opaque_callback_data`. A send to a `recipient` gets statuses with `recipient_user_id` and no `recipient_id`, as Meta sends when it cannot share the number. `sent` and `delivered` carry `pricing`: a template send gets `{ billable: true, pricing_model: 'PMP', type: 'regular', category }`, with the category taken from the matching template the fake holds (`utility` when none matches), and any other send a free customer-service price. There is no `conversation`, as from Graph API v24.0. The loop reads `graph.accepted` and `graph.templates` only, never the token, and it starts afresh after `graph.reset()`.

<!-- example: simulator-loop -->
```ts
import { CloudApiClient, type DeliveryStatus } from '@mynakit/cloud-api';
import { startFakeGraphApi } from '@mynakit/cloud-api/testing';
import { nextStatus, WebhookRouter } from '@mynakit/webhooks';
import { WebhookSimulator } from '@mynakit/webhooks/simulator';

const graph = await startFakeGraphApi();
const wa = new CloudApiClient({
  accessToken: graph.accessToken,
  phoneNumberId: graph.phoneNumberId,
  baseUrl: graph.baseUrl,
});

const router = new WebhookRouter({ appSecret: 'test-secret', verifyToken: 'test-token' });
const progress = new Map<string, DeliveryStatus>();
router.on('status', (event) => {
  const next = nextStatus(progress.get(event.messageId), event.status);
  if (next !== undefined) progress.set(event.messageId, next);
});
router.on('status.failed', (event) => console.log('failed:', event.errors[0]?.category));

const sim = new WebhookSimulator({ appSecret: 'test-secret' });
const loop = sim.loop(graph, router, {
  // The default plan is sent, delivered, read. This number cannot be reached.
  plan: ({ payload }) =>
    (payload as { to: string }).to === '15550009999'
      ? [{ status: 'failed', code: 131026 }]
      : ['sent', 'delivered', 'read'],
});

const reachable = await wa.messages.sendText({ to: '15550001111', body: 'Hello' });
const unreachable = await wa.messages.sendText({ to: '15550009999', body: 'Hello' });

await loop.flush(); // each send's statuses arrive at the router, in order
console.log(progress.get(reachable.id), progress.get(unreachable.id)); // read failed
await graph.close();
```

`plan` is a list of steps (`'sent'`, `'delivered'`, `'read'`, `'played'`, `'deleted'`, or `{ status: 'failed', code, title?, details? }`), or a function that chooses one per send. `order: 'reverse'` delivers each plan back to front, to check that your handler folds out-of-order statuses; `batch: true` puts a flush's statuses into one payload. `start(intervalMs)` flushes on a timer until `stop()`, which waits for a flush in progress.

### Replay

`replay(target, source, options?)` delivers recorded webhooks: a `.json` file, a directory (read recursively, in file-name order) or an array of `RecordedWebhook`. Each body is re-signed with the simulator's secret, since a recording's original signature means nothing once the body is scrubbed. A recording is `{ meta: { recordedOn, receivedAt?, graphVersion?, events?, nonAsciiEscaped? }, body }`. `timing: 'none'` (the default) delivers back to back; `'recorded'` keeps the gaps between the `receivedAt` times, divided by `speed` (1 by default) and capped at `maxDelayMs` (5 000 by default). A file that fails the format check makes `replay` throw, naming the file, before anything is delivered. `loadRecordedWebhooks(path)` reads the same files for you to filter first.

<!-- example: simulator-replay -->
```ts
import { WebhookRouter } from '@mynakit/webhooks';
import { loadRecordedWebhooks, WebhookSimulator } from '@mynakit/webhooks/simulator';

const router = new WebhookRouter({
  appSecret: process.env.MYNA_APP_SECRET!,
  verifyToken: process.env.WHATSAPP_VERIFY_TOKEN!,
  dedupe: false, // so the same files can go in again
});
router.on('*', (event) => console.log(event.name));

const sim = new WebhookSimulator({ appSecret: process.env.MYNA_APP_SECRET! });

// Back to back, in file-name order.
const results = await sim.replay(router, './fixtures/webhooks');
console.log(results.map((result) => result.status)); // 200,200,200

// With Meta's own spacing, four times faster.
await sim.replay(router, './fixtures/webhooks', { timing: 'recorded', speed: 4 });

// Or choose the recordings yourself.
const recorded = await loadRecordedWebhooks('./fixtures/webhooks');
await sim.replay(
  router,
  recorded.filter((webhook) => webhook.meta.events?.includes('status.read')),
);
```

### The command line

`myna-webhooks` does the same from a shell, against a server you have running locally.

```bash
read -rs MYNA_APP_SECRET && export MYNA_APP_SECRET   # the router's app secret, read without echo
npx myna-webhooks events                              # every event name
npx myna-webhooks send message.text --url http://127.0.0.1:3000/webhook --text "Hello"
npx myna-webhooks send status.failed --url http://127.0.0.1:3000/webhook --input '{"code":131047}'
npx myna-webhooks replay ./fixtures/webhooks --url http://127.0.0.1:3000/webhook --timing recorded --speed 4
```

```text
myna-webhooks send <event-name> --url <url> [--app-secret <s>] [--input <json>] [--from <digits>] [--text <body>] [--message-id <id>] [--allow-remote]
myna-webhooks replay <file-or-dir>... --url <url> [--app-secret <s>] [--timing none|recorded] [--speed <n>] [--max-delay <ms>] [--allow-remote]
myna-webhooks events
myna-webhooks --help
```

The secret comes from `--app-secret` or from `MYNA_APP_SECRET`; prefer the environment variable, which keeps the secret out of your shell history. The CLI never prints it. `--input` is the builder's input as JSON. `--from` sets the sender of a message, or the recipient of a status; `--message-id` sets a message's `id`, or a status's `messageId`; `--text` sets the body of `message.text`. As in the library, only loopback URLs are accepted unless you pass `--allow-remote`. Each delivery prints one line, `<event or file>: <status>`, and for an answer that is not 2xx the start of its body follows on the same line (up to 200 characters, whitespace collapsed): `message.text: 200`, or `fixtures/webhooks/1-text.json: 401 Unauthorized`. The exit code is 0 when every delivery got a 2xx answer, 1 on any other answer or a network error, and 2 on a usage error.

## Recording real webhooks

The repository's contract tests replay payloads recorded from a real test number and scrubbed of phone numbers, names, ids and message content, so Myna's schemas are checked against what Meta actually sends. The recorder is a live test. With `MYNA_LIVE=1`, `MYNA_RECORD=1`, `MYNA_LIVE_APP_SECRET` and `MYNA_LIVE_VERIFY_TOKEN` set, `pnpm test:live` starts a listener on 127.0.0.1 (port `MYNA_RECORD_PORT`, 8787 by default) for `MYNA_RECORD_SECONDS` (300 by default). It answers the handshake, ignores anything that is not correctly signed, and writes one scrubbed recording per verified POST under `packages/webhooks/test/fixtures/recorded/`. You expose that port through a tunnel and, for the length of the run, point your own app's callback URL and verify token at it; this replaces your existing callback until you set it back. With `MYNA_LIVE_ACCESS_TOKEN` and `MYNA_LIVE_PHONE_NUMBER_ID` also set, it answers the first inbound text once, so the run also records the reply's statuses. What it writes replays with `myna-webhooks replay` or `sim.replay()`.

## Not yet

- Persisting events or payloads, a dashboard, and capturing, forwarding or diverting live traffic to a developer machine.
- Queue adapters and retrying handler work. The 200 has gone out by then, so the application owns retries; Dispatch shows a handler that enqueues and a worker that calls `router.dispatch()`.
- A dedupe store other than the in-memory one. The interface is shaped for a shared store, and Deduplication sketches one for Redis.
- Ordering across payloads, and per-contact serialisation.
- Flows beyond the completion message: the data-exchange endpoint (encryption and signing included) and the `flows` field, which arrives as `change.unknown`.
- Downloading media on receipt. Events carry `mediaId`; the handler or a queued job downloads it.
- Typed events for fields outside the business account and phone number scope: `account_alerts`, `account_review_update`, `business_capability_update`, `message_template_components_update`, `security`, `partner_solutions`, `payment_configuration_update`, `automatic_events`, the coexistence fields `history`, `smb_message_echoes` and `smb_app_state_sync`, and the group lifecycle fields. They arrive as `change.unknown`.
- Group messaging semantics: `group_id`, `recipient_type` and `recipient_participant_id` pass through untyped.
- Framework-specific packages, adapters or type imports for Express, Fastify, Next.js or Hono. The two adapters and the recipes above cover them.
- Edge runtimes without `node:crypto`. mTLS and allow-listing Meta's addresses are deployment concerns.
- Sending from the router: no automatic mark-as-read and no replies. Handlers send through `@mynakit/cloud-api`.
- A predicate for the 24-hour customer service window. It arrives with the campaigns package, its first consumer.
- Calling `subscribed_apps`. It is documented above, and this package does not call it.
- Branded id types.
