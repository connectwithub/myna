# @mynakit/campaigns

Send one approved WhatsApp template to a large audience from any number of application instances, at your number's throughput, with at most one accepted message per recipient per run, retries driven by Meta's error codes, and pause, resume and cancel. It runs on BullMQ, so it needs Redis; in-memory versions of the store, the queue and the rate limiter run the same logic in one process, for tests.

```bash
pnpm add @mynakit/campaigns @mynakit/cloud-api ioredis
```

Requires Node 22 or later and, in production, a Redis server. ESM only. The runtime dependencies are `@mynakit/cloud-api`, `bullmq` and `zod`. `ioredis` is a peer dependency, so the connection you create is the one the package uses: two copies of ioredis have incompatible types.

## Sixty seconds

<!-- example: sixty-seconds -->
```ts
import { setTimeout as sleep } from 'node:timers/promises';
import {
  audienceFromArray,
  BullMqCampaignQueue,
  type CampaignRecipient,
  CampaignRunner,
  type CampaignRunnerOptions,
  RedisCampaignStore,
  RedisTokenBucket,
} from '@mynakit/campaigns';
import { Redis } from 'ioredis';

// One connection serves the store, the rate limiter and the queue. BullMQ needs null here.
const redis = new Redis(process.env.REDIS_URL!, { maxRetriesPerRequest: null });
const bucket = new RedisTokenBucket({ connection: redis });

// A real resolver reads your database. Use a contact id as the key: the default key is
// the digits of the phone number, or the whole business-scoped user id, and keys are
// what the store keeps.
const contacts: CampaignRecipient[] = [
  { to: '15550001001', key: 'ana' },
  { to: '15550001002', key: 'ben' },
  { to: '15550001003', key: 'chloe' },
];

const options: CampaignRunnerOptions = {
  store: new RedisCampaignStore({ connection: redis }),
  queue: new BullMqCampaignQueue({ connection: redis }),
  bucket,
  client: {
    accessToken: process.env.WHATSAPP_TOKEN!,
    phoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID!,
  },
  audience: () => audienceFromArray(contacts),
  hooks: {
    onProgress: ({ status, counters }) => console.log(status, counters),
  },
};
const runner = new CampaignRunner(options);
await runner.run(); // starts this process's worker; every process that sends calls it

await runner.create({
  id: 'spring-sale',
  phoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID!,
  template: { name: 'spring_sale', language: 'en_US', body: ['10%'] },
  audience: { list: 'spring-sale' }, // handed to your resolver, which here ignores it
});

// With no startAt, create starts the run. A script waits for it; a service carries on.
while ((await runner.get('spring-sale'))?.run.status === 'running') await sleep(200);
console.log((await runner.get('spring-sale'))?.counters);

await runner.close();
await redis.quit();
```

`create` checks the campaign, stores it and, when it has no `startAt` (or a past one), starts the run. `run()` starts this process's worker. Call it in every process that sends; `create`, `pause`, `get` and the rest work from any process that shares the store. `client` takes the options of a `CloudApiClient`, or a function that returns them (see [Rate limits](#rate-limits)). The runner builds the client itself and turns the transport's retries off, because it retries by error code.

Delivery, read and failure arrive later as status webhooks. With `@mynakit/webhooks`, one handler passes every status on. `router` is your `WebhookRouter`; statuses of messages that are not campaign sends are ignored, so pass them all:

<!-- example: status-webhook -->
```ts
router.on('status', (event) =>
  runner.applyStatus({
    messageId: event.messageId,
    callbackData: event.callbackData,
    status: event.status,
    timestamp: event.update.timestamp,
    errors: event.errors.map((error) => error.raw),
    pricing: event.pricing,
  }),
);
```

That is the whole integration. This package does not depend on `@mynakit/webhooks` or on a web framework. Every campaign send carries callback data of its own, `mc1|{campaignId}|{runAttempt}|{recipientKey}`, in `biz_opaque_callback_data`, and Meta echoes it in every status of the message. A status therefore finds its recipient even when the send's answer never arrived. The runner owns that field, so a campaign send takes no `callbackData` of yours. If `applyStatus` throws `ValidationError`, your webhook handler should still answer 200.

The examples below use the `options` and `runner` from this one, and the `spring-sale` campaign once it has finished.

## How a run works

A run is a sequence of conditional writes in the store and jobs in the queue. Any number of processes can take part: the state lives in the store and the queue, not in a process.

1. **Claim.** `create` (or `start`, for a campaign scheduled with a future `startAt`) moves the run to `running` in one conditional write. It raises `runAttempt`, sets `pass` to 1, calls the `reserve` hook and adds the enqueuer job. When two callers race, one wins and the other gets `CampaignConflictError`.
2. **Enqueue.** The enqueuer reads your audience in batches of `batchSize`. It checks each recipient (an invalid one is recorded `skipped` with the reason `invalid_recipient`, and the run goes on), asks the store which keys still need a send, and adds one send job per recipient. At most `maxOutstanding` recipients that are new to the attempt are pending at once, so Redis holds a bounded number of jobs whatever the size of the audience.
3. **Attempt.** A send job reads the run's status, waits for a token from the rate limiter, claims the recipient, sends the template, and records what Meta answered. The status is read again after the token is granted and immediately before the claim, so a pause, a halt or a cancel stops sends within one send per worker slot. A paused run spends no tokens.
4. **Pass.** `resume` starts a new pass over the same run attempt. Its enqueuer reads the audience from the start and adds a job only for recipients that have no record or are still `queued` or `retrying`. Everyone who was sent, failed, left `unknown` or skipped is left alone. At the end of the pass, recipients that are still waiting but were not in the audience this time are `skipped` with the reason `not_in_audience`.

The run is `completed` when the pass has finished and every recipient is `sent`, `failed`, `unknown` or `skipped`.

`runAttempt` goes up by one each time a run starts, and never otherwise. Today a finished campaign cannot be run again, so it is 1 throughout, but every record, job id and callback data carries it. `pass` goes up by one on each `resume`.

Jobs have deterministic ids: `s|{campaignId}|{runAttempt}|{recipientKey}` for a send and `e|{campaignId}|{runAttempt}|{pass}` for an enqueuer. Campaign and tenant ids match `[A-Za-z0-9_-]{1,64}` and recipient keys match `[A-Za-z0-9._@+=-]{1,135}`, so an id never contains `:`, which BullMQ forbids. BullMQ ignores an add whose id is still waiting or running, and jobs are removed as soon as they end, whether they succeeded or not, so an id blocks a duplicate only while its job is alive.

### Recipient states

| State | Meaning | Counts as |
|---|---|---|
| `queued` | enqueued in this attempt, not claimed yet | pending |
| `sending` | claimed; a request may be in flight | pending |
| `retrying` | Meta rejected the last request with its own error, so nothing was accepted; a retry is due | pending |
| `sent` | Meta accepted the message and returned its id | `sent` |
| `delivered`, `read` | reported by status webhooks | `sent`, `delivered` (and `read`) |
| `deleted` | the business deleted a delivered message; still charged | `sent`, `delivered` |
| `failed` | refused for this recipient, retries used up, or a `failed` status | `failed` |
| `unknown` | Meta may or may not have accepted it | `unknown` |
| `skipped` | never sent: cancelled, invalid, or no longer in the audience | `skipped` |

Every recipient with a record also counts in `queued`, so `queued` is the size of the run so far.

### The guarantee

At most one message is accepted by Meta per recipient per run attempt. It rests on the recipient's record in the store, not on BullMQ:

- A job may send only after it moves the recipient from `queued` or `retrying` to `sending` in one conditional write, and only one writer can win that move.
- The only way back from `sending` to a sendable state is an error object from Meta. Such an object means Meta rejected the request, so nothing was accepted.
- A job that finds the recipient already `sending` never sends. It records `unknown`.

Job ids stop duplicate jobs; the claim stops duplicate sends. The boundary is exact:

| | Guarantee |
|---|---|
| Sends | at most once per recipient per run attempt, counted in messages Meta accepted |
| Enqueueing | at least once, deduplicated by job id and by the recipient's record |
| Status updates | arrive at least once, and count effectively once |
| Hooks | at most once per transition |

So a crash between the send and the store write leaves the recipient `unknown`, and never resends it. Where the process can die, and what is left:

| The process dies... | Recipient is left in | Then | Messages accepted |
|---|---|---|---|
| before the claim | `queued` or `retrying` | the job runs again as normal | 1 |
| after the claim, before the request leaves | `sending` | the job runs again, finds `sending`, records `unknown` | 0 |
| in the middle of the request | `sending` | `unknown`; if Meta accepted it, its `sent` status settles it | 0 or 1 |
| after Meta answered, before the store write | `sending` | `unknown`; the `sent` status settles it | 1 |
| after the store write, before the hooks | the new state | the job runs again and finds nothing to do; the hook call is lost | 1 |
| in the enqueuer | none yet | the job runs again; job ids and records deduplicate | none yet |

A claim whose job is gone does not stay `sending` forever: the tick records a recipient that has been `sending` for longer than `staleClaimMs` (10 minutes by default) as `unknown`.

### Unknown recipients

Meta has no idempotency key. A dropped connection, a 5xx without a Meta error body, a 2xx without a message id and a crash mid-request can each hide an accepted message, and sending again would reach a person twice. So these recipients are recorded `unknown`, counted, reported through `onRecipientOutcome`, and **never resent automatically**. They wait for a status webhook, which settles them through the callback data even when no message id was ever recorded. A run completes with its `unknown` recipients counted. Resending them is your decision, and no method here resends: list them and look.

<!-- example: unknown-recipients -->
```ts
let cursor: string | undefined;
do {
  const page = await runner.recipients('spring-sale', { states: ['unknown'], cursor });
  for (const record of page.recipients) console.log(record.key, record.reason);
  cursor = page.cursor;
} while (cursor !== undefined);
```

A record holds the recipient key, never the phone number or business-scoped user id beyond the key, so keep contact ids as keys and look the number or user id up in your own data.

## Outcomes

When a send fails, the sender decides what to do from the error: `cloud-api` classifies Meta's code into a category, and the sender maps the code and category to one of five actions.

| Action | What happens |
|---|---|
| `retry` | The recipient goes to `retrying` and the job runs again after a backoff: the larger of `Retry-After` and a jittered exponential from 1 s, capped at 60 s. The retries are BullMQ attempts (`maxAttempts`, default 5). On the last attempt the recipient is `failed` with the reason `retries_exhausted`. |
| `fail-recipient` | The recipient is `failed` with Meta's code, and the run goes on. |
| `halt-run` | The run is `halted` with the code as its reason, and sends stop. The recipient goes back to `retrying`, so a `resume` after you fix the cause sends to it. |
| `pause-for-limit` | The number's bucket is blocked, and the run is `paused` until the limit clears. See below. |
| `delivery-unknown` | Meta may have accepted the message. The recipient is `unknown` and is never resent. |

`DEFAULT_CODE_ACTIONS` holds the codes that do not follow their category:

| Codes | Action | Why |
|---|---|---|
| 130429 | `pause-for-limit` | the number's throughput; retrying at once adds load |
| 131056 | `retry` | the pair limit is per recipient: this recipient is retried after 4^k seconds (k counts its earlier 131056s from 0), and the run never stops for it |
| 4, 80007 | `retry` | app and account call limits clear in minutes |
| 131048, 133016 | `halt-run` | a quality or account restriction; going on harms the number |
| 0, 3, 10, 190, 131005 | `halt-run` | authorization: every later send fails the same way |
| 132000, 132001, 132015, 132016, 132068, 132069 | `halt-run` | the template or its definition; 132015 and 132016 mean it is paused or being paused |
| 132005, 132007, 132012 | `fail-recipient` | this recipient's values |
| 131031, 131037, 131042, 131045, 133010, 368, 100/33 | `halt-run` | the account or the phone-number id cannot send (`100/33` is code 100 with subcode 33) |
| 131053 | `halt-run` | the header media cannot be fetched, and every recipient shares it |

Every other code follows its category: `recipient` and `permanent` codes (131026, 131030, 131047, 131049, 131050, 131062 and the rest) fail the recipient, `transient` codes (1, 2, 131000, 131016, 131057, 133004) retry, `auth` and `template` codes halt the run, and `rate_limit` codes retry. An error that is not Meta's answer gives `delivery-unknown`: a `NetworkError` with `deliveryUnknown`, an `UnexpectedResponseError` and anything that is not a Myna error. A `ValidationError` (the recipient's template values break Meta's limits) fails the recipient without a request.

Three rules sit on top of the table:

- **Pausing for a limit.** A 130429 blocks the number's bucket until `Retry-After` when Meta sent one, otherwise for 1 s, doubling with each consecutive 130429 on that number, up to 60 s. The run is `paused` with the reason `rate_limit` and a `resumeAt`, and goes back to `running` by itself: the first send job that finds `resumeAt` has passed does it, and the tick is the backstop. A pause spends no attempt of the job. After `maxLimitPauses` (default 8) pauses in a row without an accepted send, the run halts with the reason `rate_limited`.
- **The breaker.** `haltAfterFailures` (default 50) `fail-recipient` decisions in a row in the `template` or `permanent` category, or from a `ValidationError`, halt the run with the reason `repeated_failures`. A failure in the `recipient` category never counts, because a stale list can fail many recipients in a row without anything being wrong.
- **Once accepted.** After Meta has accepted a message, Myna never sends to that recipient again in the run. A `failed` status only fails the recipient, and halts the run when its code's action is `halt-run`. That covers template pacing: a send answered `held_for_quality_assessment` counts as accepted (the record and `onRecipientOutcome` carry the `messageStatus`), and if Meta later drops it with a `failed` 132015, the recipient fails and the run halts.

A 131049 arrives as a `failed` status and fails the recipient. Meta says to wait at least 24 hours before sending to that person again; this package does not schedule that.

Override any code with `actions`, a map from code (or `'100/33'`) to action. Codes you leave out keep their defaults. `classifyOutcome` is the function the sender uses, so you can check a decision without a run:

<!-- example: outcomes -->
```ts
import { CampaignRunner, classifyOutcome, DEFAULT_CODE_ACTIONS } from '@mynakit/campaigns';

console.log(DEFAULT_CODE_ACTIONS['132015']); // 'halt-run': the template is paused
console.log(classifyOutcome({ code: 131056 }).action); // 'retry'

// Fail a recipient at the pair limit instead of waiting for it.
const actions = { '131056': 'fail-recipient' } as const;
console.log(classifyOutcome({ code: 131056 }, { actions }).action); // 'fail-recipient'

const runner = new CampaignRunner({ ...options, actions });
```

`classifyOutcome` takes a thrown error or a webhook error object (`{ code }`), and copies `retryAfterMs` from the error into the decision.

## Rate limits

Meta caps a number at 80 messages per second by default, and at 1,000 after an automatic upgrade. Going over gives 130429. The cap counts inbound and outbound messages together, so lower `throughput` for a number with heavy inbound traffic.

The runner takes one token per send from a bucket for the phone number, keyed by its id, and from a second bucket for the tenant when the campaign has a `tenantId` and `rateLimit.tenantThroughput` is set. It takes from every bucket that applies, all or none, in one atomic step. A bucket for throughput `t` holds `ceil(t / 10)` tokens and refills `t - ceil(t / 10)` per second, so no window of one second carries more than `t` sends; at 80 that is 8 tokens and 72 per second. `throughput` and `tenantThroughput` each take a number or a function of the phone-number id or tenant id.

`bucket` is a required option. Without it several instances would each pace themselves and together send several times the number's throughput. `RedisTokenBucket` is one Lua script and takes its time from Redis, never from the clock of an instance. **It fails closed.** When Redis errors or misses its deadline (`timeoutMs`, 250 ms by default), it answers from an in-process bucket at `fallbackFraction` (a quarter by default) of each rate, never less than one per second, and keeps honouring the last block it saw. It never grants unpaced. Such an answer has `degraded: true`, and the runner reports it to `onError` once per outage with `source: 'bucket'`. While a process paces from the fallback, its `onProgress` events carry `degraded: true`. A wait of up to 250 ms is slept in the worker slot; a longer one defers the job without spending an attempt.

Tenants usually bring their own token, which is what the function form of `client` is for. It gets the campaign id, the tenant id and the phone-number id, and the runner builds one client per phone number. `create` resolves the client first, and rejects a client whose `phoneNumberId` differs from the campaign's.

<!-- example: tenants -->
```ts
import { CampaignRunner } from '@mynakit/campaigns';

const tokens = new Map([['acme', process.env.WHATSAPP_TOKEN!]]);
const upgradedNumber = process.env.WHATSAPP_PHONE_NUMBER_ID!;

const runner = new CampaignRunner({
  ...options,
  client: ({ tenantId, phoneNumberId }) => {
    const accessToken = tokens.get(tenantId ?? '');
    if (accessToken === undefined) throw new Error(`No token for tenant ${tenantId}`);
    return { accessToken, phoneNumberId };
  },
  rateLimit: {
    throughput: (phoneNumberId) => (phoneNumberId === upgradedNumber ? 1000 : 80),
    tenantThroughput: 100, // all of one tenant's numbers together
  },
});
await runner.run();

await runner.create({
  id: 'acme-welcome',
  tenantId: 'acme',
  phoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID!,
  template: { name: 'welcome', language: 'en_US' },
  audience: { list: 'acme-new-customers' },
});
```

Meta counts every message against the number's throughput, so your own sends to the same number should draw from the same bucket. Use the key `number:{phoneNumberId}` (and `tenant:{tenantId}` for a tenant) with the capacity and refill the runner uses:

<!-- example: shared-bucket -->
```ts
import { setTimeout as sleep } from 'node:timers/promises';
import { CloudApiClient } from '@mynakit/cloud-api';

const wa = new CloudApiClient({
  accessToken: process.env.WHATSAPP_TOKEN!,
  phoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID!,
});

const throughput = 80;
const capacity = Math.ceil(throughput / 10);
const request = {
  buckets: [
    {
      key: `number:${process.env.WHATSAPP_PHONE_NUMBER_ID}`,
      capacity,
      refillPerSecond: throughput - capacity,
    },
  ],
};

// Wait for a token from the bucket the runner draws on, then send.
for (;;) {
  const { granted, waitMs } = await bucket.take(request);
  if (granted) break;
  await sleep(waitMs);
}
await wa.messages.sendText({ to: '15550001001', body: 'Your order has shipped' });
```

## Pause, resume, cancel, purge

| From | Call or event | To |
|---|---|---|
| none | `create` with a future `startAt` | `scheduled` |
| none, `scheduled` | `create` without `startAt`, `start`, or the tick at `startAt` | `running` |
| `running` | `pause` | `paused` (reason `manual`) |
| `running` | a 130429 | `paused` (reason `rate_limit`, with `resumeAt`) |
| `paused` for a rate limit | `resumeAt` has passed | `running` |
| `paused`, `halted` | `resume` | `running`, with the next `pass` |
| `running`, `paused` for a rate limit | a `halt-run` action, the breaker, `maxLimitPauses`, an audience that cannot be read, or a refused `reserve` | `halted` |
| `scheduled`, `running`, `paused`, `halted` | `cancel` | `cancelled` |
| `running` | the pass has finished and nothing is pending | `completed` |

`cancelled` and `completed` are final. Any call the table does not allow throws `CampaignConflictError`, which carries the campaign id, the status it found and the operation it refused. A campaign that does not exist (or was purged, or expired) throws `CampaignNotFoundError`.

<!-- example: run-lifecycle -->
```ts
import { CampaignConflictError } from '@mynakit/campaigns';

// A start time in the future stores the campaign as scheduled. The tick starts it then;
// start() starts it now.
const campaign = await runner.create({
  id: 'summer-sale',
  phoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID!,
  template: { name: 'summer_sale', language: 'en_US', body: ['15%'] },
  audience: { list: 'summer-sale' },
  startAt: new Date(Date.now() + 60 * 60 * 1000),
});
console.log(campaign.run.status); // 'scheduled'

await runner.start('summer-sale'); // running
await runner.pause('summer-sale'); // paused: sends already past their claim finish, no new claim follows
await runner.resume('summer-sale'); // running, in a new pass over the audience
await runner.cancel('summer-sale'); // cancelled for good: recipients not yet sent are skipped

try {
  await runner.resume('summer-sale');
} catch (error) {
  if (!(error instanceof CampaignConflictError)) throw error;
  console.log(`cannot ${error.operation}: the campaign is ${error.status}`);
}

await runner.purge('summer-sale'); // delete its records now rather than at retention
```

A pause takes effect within one send per worker slot: a send that has already claimed its recipient finishes and records its outcome, and nothing is claimed after that. The recipients a pause leaves behind stay `queued` or `retrying`, and `resume` enqueues them again. A halted run waits for you. Fix the cause (an auth error needs a new token, a paused template needs reactivating, a media id that cannot be fetched needs uploading again) and call `resume`.

The audience is read again on every pass. Between a pause and the resume you can add recipients, which are sent, and remove ones that were never sent, which are `skipped` with the reason `not_in_audience`.

`start` is for a campaign created with a future `startAt`; the tick (`tickMs`, every 5 s by default) starts it when it is due, so a scheduled campaign starts within a tick of its `startAt`. `get` returns the stored campaign with `run` (status, `runAttempt`, `pass`, `pauseReason`, `resumeAt`, `haltReason`, `total`, and the times) and `counters`. `recipients` lists the records of the current run attempt, ordered by key, optionally by state, a page at a time.

`purge` deletes a campaign's records at once and refuses one that is `scheduled`, `running` or `paused`. Left alone, a completed or cancelled campaign expires after `retentionMs`, 30 days by default, set on the store.

## Hooks

Hooks are plain functions in `hooks`. Every one is awaited for at most `hookTimeoutMs` (5 s by default). A hook that throws or times out is reported to `onError` and the run goes on: a hook never fails a run.

| Hook | Called |
|---|---|
| `onProgress` | with the run's status and counters, and `degraded` when this process paces from the bucket's fallback, at most once per campaign per `progressIntervalMs` (1 s) in each process, and once on every change of the run's status |
| `onRecipientOutcome` | when a recipient's state changes, with the previous and new state, the reason, the message id, the `messageStatus` Meta answered with, and the decision and error behind a failed send |
| `onRunStateChange` | when the run's status changes, with the old and new status and the whole run state |
| `reserve` | once per start, before the first enqueue, with the audience count. Return `false` to refuse the start: the run is `halted` with the reason `reservation_refused` before any request. A throw or a timeout does not refuse it. |
| `settle` | once per recipient, when it first reaches `delivered` (charge, with the last `pricing` Meta sent), `failed` or `skipped` (release) |
| `onError` | when a hook fails, the token bucket falls back to its in-process answer, a job fails, or the tick fails |

Hooks run after the store write that caused them, in the process that made it: a worker for sends, the caller of `applyStatus` for statuses. So every process that runs a worker or calls `applyStatus` must configure the same hooks. A hook is called at most once per transition, which means a crash between the write and the call loses the call. The store is the record of truth, and `recipients()` reconciles.

Money moves on webhooks, never on `sent`. An `unknown` recipient waits for its status, and `deleted` follows a delivery, so it never refunds. `campaignId`, `runAttempt` and `recipientKey` together make a stable key for an idempotent ledger entry. Meta says to bill on `pricing.type` and `billable` rather than on `category` alone.

<!-- example: hooks -->
```ts
import { setTimeout as sleep } from 'node:timers/promises';
import { CampaignRunner } from '@mynakit/campaigns';

// Your own ledger, in whatever you keep money in.
const wallet = { cents: 1_000 };
const PRICE_CENTS = 5;

const runner = new CampaignRunner({
  ...options,
  hooks: {
    onProgress: ({ campaignId, status, counters }) =>
      console.log(campaignId, status, `${counters.sent} of ${counters.queued} sent`),
    onRunStateChange: ({ campaignId, from, to }) => console.log(`${campaignId}: ${from} -> ${to}`),
    onRecipientOutcome: ({ recipientKey, state, reason }) => {
      if (state === 'failed') console.log(`${recipientKey} failed: ${reason}`);
    },
    // Refuse the start when the wallet cannot cover the audience.
    reserve: ({ count }) => wallet.cents >= count * PRICE_CENTS,
    // Charge by what Meta billed, once, when the message is delivered.
    settle: ({ outcome, pricing }) => {
      if (outcome === 'delivered' && pricing?.type === 'regular') wallet.cents -= PRICE_CENTS;
    },
    onError: ({ source, hook, error }) => console.error('campaigns:', source, hook, error),
  },
});
await runner.run();

await runner.create({
  id: 'welcome-back',
  phoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID!,
  template: { name: 'welcome_back', language: 'en_US' },
  audience: { list: 'welcome-back' },
});
while ((await runner.get('welcome-back'))?.run.status === 'running') await sleep(100);
```

## Statuses

Statuses arrive unordered and more than once. `reduceStatus(current, incoming)` folds one into a recipient's state and only moves forward. Statuses are ordered by rank, never by timestamp.

| Recipient is \ status | `sent` | `delivered` | `read` | `failed` | `deleted` |
|---|---|---|---|---|---|
| `sending`, `unknown` | `sent` | `delivered` | `read` | `failed` | `deleted` |
| `sent` | unchanged | `delivered` | `read` | `failed` | `deleted` |
| `delivered` | unchanged | unchanged | `read` | unchanged | `deleted` |
| `read` | unchanged | unchanged | unchanged | unchanged | `deleted` |
| `queued`, `retrying`, `failed`, `deleted`, `skipped` | unchanged | unchanged | unchanged | unchanged | unchanged |

Any other status (`played`, or one Meta adds later) is ignored.

<!-- example: statuses -->
```ts
import { reduceStatus } from '@mynakit/campaigns';

console.log(reduceStatus('sent', 'delivered')); // 'delivered'
console.log(reduceStatus('read', 'sent')); // 'read': a late sent changes nothing
console.log(reduceStatus('delivered', 'failed')); // 'delivered': a delivered message cannot fail
console.log(reduceStatus('unknown', 'sent')); // 'sent': a status settles an unknown recipient
console.log(reduceStatus('sent', 'played')); // 'sent': statuses it does not model are ignored
```

`applyStatus` answers with the `outcome` and, when it found the recipient, its campaign, key and state:

- `applied`: the recipient's state changed.
- `unchanged`: the recipient was found, and the status changed nothing (a duplicate, a late `sent`).
- `parked`: the status has no callback data, and no recipient holds its message id yet. It is kept for `parkedStatusTtlMs` (10 minutes by default) and applied when a send records that id.
- `ignored`: the callback data is not Myna's, or names a campaign or run attempt the store does not hold. Nothing is written.

A status can beat the answer to the send itself. If its callback data names a recipient that is still `sending`, it is applied to that record, and the send's own `sent` then cannot move it back.

The counters of a run attempt:

| Counter | Counts |
|---|---|
| `queued` | recipients with a record |
| `sent` | recipients in `sent`, `delivered`, `read` or `deleted` |
| `delivered` | recipients that ever reached `delivered`, `read` or `deleted`. A `read` without a `delivered` counts in both, because Meta skips `delivered` when the user already has the chat open. |
| `read` | recipients that ever reached `read` |
| `failed`, `unknown`, `skipped` | recipients now in that state |

`sent + failed + unknown + skipped` never exceeds `queued`, and equals it when nothing is pending. `read <= delivered <= sent`. A state change and its counter changes are one atomic store operation, so applying a status twice changes nothing. A `failed` status for a message that was already `sent` (a 131049, say) makes that recipient `failed`: `sent` goes down by one and `failed` up by one, and no request is made.

## In production

- **Redis.** One ioredis connection serves the store, the bucket and the queue. A worker needs `maxRetriesPerRequest: null`. CI runs against Redis 7.
- **Connections.** `RedisCampaignStore`, `RedisTokenBucket` and `BullMqCampaignQueue` each take `connection` as an ioredis connection, its options or a Redis URL. A connection you pass in stays yours: close it after `runner.close()`. One a class opened from options or a URL is closed by that class's `close()`: `runner.close()` closes the queue, and `store.close()` and `bucket.close()` close theirs. Leave the connection's `keyPrefix` unset and use each class's `prefix` instead; a connection with a `keyPrefix` is refused.
- **`maxmemory-policy noeviction`.** Required, as BullMQ requires it. An evicted recipient record would let a resume send to that person again. Completed and cancelled campaigns expire on their own; do not rely on eviction to clear Redis.
- **Keys.** Campaign keys are `{prefix}:{campaignId}:…`, with the default prefix `myna:campaigns`, plus `{prefix}:scheduled`, `{prefix}:active`, `{prefix}:message:{messageId}`, `{prefix}:parked:{messageId}` and the buckets, `{prefix}:bucket:number:{phoneNumberId}` and `{prefix}:bucket:tenant:{tenantId}` (a campaign id cannot be `scheduled`, `active`, `bucket`, `parked` or `message`). BullMQ keeps its own keys under its prefix and the queue name, `myna-campaigns` by default. Set `prefix` and `queueName` to share a Redis between applications. `purge` builds its key pattern from a checked id, so it can only match that campaign.
- **Tokens never reach Redis.** A send job holds the campaign id, the run attempt, the recipient key, the recipient's `to` or `recipient`, whichever the row named, and its template values. The access token stays in your process.
- **Personal data.** Recipient records hold the key, not the number or user id. Use a contact id as the key; the default is the digits of `to`, or `recipient` whole.
- **Every process that sends** calls `run()`, with the same `bucket` and hooks. Processes that only create, control or read campaigns, or only call `applyStatus`, do not.
- **Shutdown.** On SIGTERM, call `close`. It stops taking jobs, lets sends that have claimed their recipient finish, defers the other jobs, and closes the queue, all within `timeoutMs` (10 s by default). Another process, or this one after it restarts, carries on from the records.

<!-- example: shutdown -->
```ts
process.on('SIGTERM', async () => {
  await runner.close({ timeoutMs: 20_000 });
  await redis.quit();
  process.exit(0);
});
```

## Audiences

An audience is a count and a way to read the recipients from the start, because every pass reads it again. `audienceFromArray` serves an array. `audienceFromIterable` serves an iterable or an async iterable together with its `count`, a number or a function. Pass it a function that returns a fresh iterable, an async generator function for instance, so that every pass starts over. The runner's `audience` option is a function of the stored campaign, so the `audience` reference you stored with `create` (any JSON) reaches your resolver.

A recipient is `to` or `recipient`, exactly one, plus an optional `key` and optional `header`, `body` and `buttons` values that replace the campaign's, field by field. `to` is a phone number (digits, optionally after a `+`); `recipient` is a business-scoped user id, whole, as a webhook gave it. A recipient that breaks the schema is recorded `skipped` with the reason `invalid_recipient`, a key that appears twice is sent to once, and a `count()` that differs from what the iterator yields does not stop the run from completing. An empty audience completes at once.

Give each person one row. When you know both the phone number and the user id, send by phone: it keeps the user inside Meta's 30-day window, so later webhooks keep carrying the number (`sendTargetOf` in `@mynakit/webhooks` makes the same choice for a single message). Use a contact id as `key` either way, so neither reaches the store. One-tap, zero-tap and copy-code authentication templates need `to`: Meta refuses them by `recipient` with 131062, which fails that recipient and leaves the rest of the run alone. A Meta test number refuses every `recipient` with 131030.

<!-- example: audiences -->
```ts
import { audienceFromIterable, type CampaignRecipient, CampaignRunner } from '@mynakit/campaigns';

interface Contact {
  id: string;
  phone?: string;
  userId?: string;
  firstName: string;
}
const segments: Record<string, Contact[]> = {
  'new-customers': [
    { id: 'ana', phone: '+15550001001', firstName: 'Ana' },
    { id: 'ben', phone: '+15550001002', userId: 'US.8f3a2c1b', firstName: 'Ben' },
    // Known only by the business-scoped user id a webhook carried.
    { id: 'chloe', userId: 'US.5d7e9a04', firstName: 'Chloe' },
  ],
};

async function* recipientsOf(segment: string): AsyncGenerator<CampaignRecipient> {
  for (const contact of segments[segment] ?? []) {
    const values = { key: contact.id, body: [contact.firstName] };
    // The phone number when there is one: it keeps the user in Meta's 30-day window.
    if (contact.phone !== undefined) yield { to: contact.phone, ...values };
    else if (contact.userId !== undefined) yield { recipient: contact.userId, ...values };
  }
}

const runner = new CampaignRunner({
  ...options,
  audience: (campaign) => {
    const { segment } = campaign.audience as { segment: string };
    return audienceFromIterable(() => recipientsOf(segment), {
      count: () => segments[segment]?.length ?? 0,
    });
  },
});

const audience = audienceFromIterable(() => recipientsOf('new-customers'), { count: 3 });
for await (const recipient of audience) {
  console.log(recipient.key, recipient.to ?? recipient.recipient, recipient.body);
}
```

## Options

`new CampaignRunner(options)` validates its options and throws `ValidationError` for one out of range. `DEFAULT_RUNNER_OPTIONS` holds the defaults.

| Option | Default | |
|---|---|---|
| `store` | none | where campaigns, runs and recipients live: `RedisCampaignStore`, `MemoryCampaignStore`, or your own `CampaignStore` |
| `queue` | none | where jobs wait: `BullMqCampaignQueue`, `MemoryCampaignQueue`, or your own `CampaignQueue` |
| `bucket` | none | the token bucket that paces sends: `RedisTokenBucket`, `MemoryTokenBucket`, or your own `TokenBucket` |
| `client` | none | `CloudApiClient` options, or a function of `{ campaignId, tenantId?, phoneNumberId }` that returns them |
| `audience` | none | a function of the stored campaign that returns an `Audience` |
| `rateLimit` | | `{ throughput?, tenantThroughput? }`, each a number or a function |
| `actions` | | per-code replacements for `DEFAULT_CODE_ACTIONS` |
| `hooks` | | `onProgress`, `onRecipientOutcome`, `onRunStateChange`, `reserve`, `settle`, `onError` |
| `concurrency` | `25` | send jobs each process runs at once; about the requests in flight that 80 messages per second need |
| `batchSize` | `500` | recipients the enqueuer reads and adds per batch |
| `maxOutstanding` | `2000` | the most recipients new to an attempt that may be pending at once |
| `maxAttempts` | `5` | attempts per send job, the first included |
| `tickMs` | `5000` | how often the tick starts due campaigns, ends rate-limit pauses, sweeps stale claims and checks completion |
| `staleClaimMs` | `600000` | how long a recipient may stay `sending` before the sweep records it `unknown` |
| `maxLimitPauses` | `8` | rate-limit pauses in a row, with no accepted send between them, before the run halts |
| `haltAfterFailures` | `50` | template or permanent failures in a row before the run halts |
| `hookTimeoutMs` | `5000` | how long each hook call may take |
| `progressIntervalMs` | `1000` | the shortest gap between two `onProgress` calls for a campaign in a process |
| `throughput` (in `rateLimit`) | `80` | messages per second for a phone number |

The stores and buckets take their own options:

| Class | Options |
|---|---|
| `RedisCampaignStore` | `connection`, `prefix` (`myna:campaigns`), `retentionMs` (30 days), `parkedStatusTtlMs` (10 minutes), `now` (Redis `TIME`) |
| `BullMqCampaignQueue` | `connection`, `queueName` (`myna-campaigns`), `prefix` (BullMQ's own) |
| `RedisTokenBucket` | `connection`, `prefix` (`myna:campaigns`), `timeoutMs` (250), `fallbackFraction` (0.25) |
| `MemoryCampaignStore` | `now`, `retentionMs`, `parkedStatusTtlMs` |
| `MemoryTokenBucket` | `now` |

## Testing without Redis

`MemoryCampaignStore`, `MemoryCampaignQueue` and `MemoryTokenBucket` run the same logic in one process. The memory queue follows BullMQ's rules for job ids, attempts and deferred jobs, so a test of the core means the same on both. Pair them with the fake Graph API from `@mynakit/cloud-api/testing`, which accepts sends, records them, and fails on request. With `failNext(failure, { when })` a failure can be aimed at one recipient among concurrent sends.

<!-- example: memory-testing -->
```ts
import { setTimeout as sleep } from 'node:timers/promises';
import {
  audienceFromArray,
  CampaignRunner,
  MemoryCampaignQueue,
  MemoryCampaignStore,
  MemoryTokenBucket,
} from '@mynakit/campaigns';
import { startFakeGraphApi } from '@mynakit/cloud-api/testing';

const graph = await startFakeGraphApi();
const recipients = Array.from({ length: 100 }, (_, i) => ({
  to: `1555000${String(i).padStart(4, '0')}`,
  key: `r${i}`,
}));

// The send to recipient 3 fails the way Meta fails a number that is not on WhatsApp.
graph.failNext(
  { kind: 'meta-error', status: 400, code: 131026 },
  { when: (request) => (request.body as { to?: string } | undefined)?.to === recipients[3]?.to },
);

const runner = new CampaignRunner({
  store: new MemoryCampaignStore(),
  queue: new MemoryCampaignQueue(),
  bucket: new MemoryTokenBucket(),
  client: {
    accessToken: graph.accessToken,
    phoneNumberId: graph.phoneNumberId,
    baseUrl: graph.baseUrl,
  },
  audience: () => audienceFromArray(recipients),
  rateLimit: { throughput: 1000 }, // so the test does not wait at Meta's 80 per second
});
await runner.run();
await runner.create({
  id: 'test-run',
  phoneNumberId: graph.phoneNumberId,
  template: { name: 'offer', language: 'en_US' },
  audience: {},
});
while ((await runner.get('test-run'))?.run.status === 'running') await sleep(20);

console.log((await runner.get('test-run'))?.counters); // sent: 99, failed: 1
console.log(graph.accepted.length); // 99

await runner.close();
await graph.close();
```

`MemoryCampaignQueue.idle()` resolves when no job is waiting, delayed or running, and `stall(jobId)` delivers a running job a second time, as BullMQ does when a worker loses its lock; both exist to test crash safety. Give `MemoryTokenBucket` and `MemoryCampaignStore` a `now` to control time.

`examples/campaign-quickstart` in the repository runs a whole campaign this way, with three sends that go wrong on purpose, and needs neither a Meta account nor Redis.

## Not yet

- Audience segmentation and contact storage. The audience resolver is yours.
- Creating templates, tracking their review and status. `@mynakit/cloud-api` has `templates`, and `@mynakit/webhooks` reports template changes. A halted run is resumed by your application.
- Opt-in and opt-out management, and per-user marketing frequency caps. A 131049 fails the recipient; wait at least 24 hours before sending to that person again.
- Analytics and any interface. Progress is counters and hooks.
- Several templates in one campaign, A/B tests, sequences, and falling back to another template.
- Messages that are not templates, which need an open conversation window per recipient.
- Personalisation beyond template parameters: a recipient's `header`, `body` and `buttons` values, with no per-recipient template or language.
- Scheduling beyond one start time: no per-recipient time zones, no send windows, no recurring campaigns, and no re-run of a finished campaign. `runAttempt` is 1 for every run, but every key and job id already carries it.
- Exactly-once delivery. Sends are at most once, enqueueing at least once, as above.
- Resending `unknown` recipients automatically.
- Enforcing the messaging limit (unique users per 24 hours, shared across a business portfolio, with no error code of its own). `reserve`, or your application, can refuse a start.
- Adaptive throughput discovery beyond the 130429 pause, and the rate-limit usage headers.
- Fairness between phone numbers on one shared queue, BullMQ's PostgreSQL backend, and Redis Cluster. A hash-tagged prefix may work; it is not tested.
- Redis clients other than ioredis.
- A media id cache and re-uploading header media. A header media id that cannot be fetched is a 131053, which halts the run: upload the media again and resume.
- Your own `callbackData` on a campaign send. The runner owns it.

## License

MIT
