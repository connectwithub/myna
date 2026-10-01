/**
 * The runner with every real part: the sender, the rate limiter on a token
 * bucket, the recipient events and the classifier of `failed` statuses, against
 * the fake Graph API. Failed statuses that halt, the pricing hooks, a refused
 * reservation, a degraded bucket, and (with Redis) retries on BullMQ.
 */
import type { Pricing } from '@mynakit/cloud-api';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { afterEach, describe, expect, it } from 'vitest';
import { encodeCallbackData } from '../src/ids.js';
import {
  audienceFromArray,
  BullMqCampaignQueue,
  type Campaign,
  type CampaignErrorEvent,
  type CampaignRecipient,
  CampaignRunner,
  type ProgressEvent,
  type RecipientOutcomeEvent,
  RedisCampaignStore,
  RedisTokenBucket,
  type ReserveInput,
  type SettleInput,
  type StatusUpdate,
} from '../src/index.js';
import {
  acceptedTo,
  callbackDataFor,
  clientOptions,
  type FakeGraphApi,
  requestsTo,
  sentTo,
  startGraph,
} from './support/fake-graph.js';
import { type Harness, recipients, startHarness } from './support/harness.js';
import { describeWithRedis, useRedisScope } from './support/redis.js';
import { waitFor } from './support/time.js';

const PRICING: Pricing = {
  billable: true,
  pricing_model: 'PMP',
  type: 'regular',
  category: 'marketing',
};

async function waitForStatus(
  runner: CampaignRunner,
  campaignId: string,
  status: Campaign['run']['status'],
  timeoutMs = 10_000,
): Promise<Campaign> {
  return waitFor(
    async () => {
      const campaign = await runner.get(campaignId);
      return campaign?.run.status === status ? campaign : undefined;
    },
    { timeoutMs, message: `${campaignId} to be ${status}` },
  );
}

/** A status webhook for the message accepted for `to`, carrying its callback data. */
function statusFor(
  graph: FakeGraphApi,
  to: string,
  status: string,
  extra: Partial<StatusUpdate> = {},
): StatusUpdate {
  const accepted = graph.accepted.find((m) => (m.payload as { to?: string }).to === to);
  return {
    messageId: accepted?.id ?? `wamid.${to}`,
    status,
    timestamp: '1790000000',
    callbackData: callbackDataFor(graph, to),
    ...extra,
  };
}

/** A `fetch` that answers the send to `to` with Meta's `held_for_quality_assessment`. */
function holdingFetch(to: string): typeof fetch {
  return async (url, init) => {
    const response = await fetch(url, init);
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as { to?: string }) : {};
    if (body.to !== to) return response;
    const answer = (await response.json()) as { messages: Array<Record<string, unknown>> };
    answer.messages[0] = { ...answer.messages[0], message_status: 'held_for_quality_assessment' };
    return new Response(JSON.stringify(answer), {
      status: response.status,
      headers: { 'content-type': 'application/json' },
    });
  };
}

describe('CampaignRunner with its real parts', () => {
  let harness: Harness;
  afterEach(() => harness.close());

  describe('failed statuses', () => {
    it('fails a sent recipient on a later failed 131049 after the run completed, without a request', async () => {
      harness = await startHarness();
      const list = recipients(10);
      harness.setAudience('c1', list);
      const runner = harness.createRunner();
      await runner.run();
      await runner.create(harness.campaign('c1'));
      const done = await waitForStatus(runner, 'c1', 'completed');
      expect(done.counters).toMatchObject({ queued: 10, sent: 10, failed: 0 });
      const requests = harness.graph.requests.length;
      const x = list[4] as CampaignRecipient;

      const result = await runner.applyStatus(
        statusFor(harness.graph, x.to, 'failed', {
          errors: [{ code: 131_049, title: 'Not delivered to maintain ecosystem health' }],
        }),
      );

      expect(result).toEqual({
        outcome: 'applied',
        campaignId: 'c1',
        recipientKey: x.key,
        state: 'failed',
      });
      const after = (await runner.get('c1')) as Campaign;
      expect(after.counters).toMatchObject({ queued: 10, sent: 9, failed: 1 });
      expect(after.run.status).toBe('completed');
      const failed = (await runner.recipients('c1', { states: ['failed'] })).recipients;
      expect(failed).toMatchObject([
        { key: x.key, reason: 'status_failed', error: { code: 131_049 } },
      ]);
      expect(harness.graph.requests).toHaveLength(requests);
    });

    it('halts a running run on a failed 132015 for a send Meta held for quality assessment', async () => {
      harness = await startHarness({ throughput: 20, concurrency: 2 });
      const list = recipients(100);
      const x = list[2] as CampaignRecipient;
      harness.setAudience('c1', list);
      const outcomes: RecipientOutcomeEvent[] = [];
      const runner = harness.createRunner({
        client: { ...harness.client, fetch: holdingFetch(x.to) },
        hooks: { onRecipientOutcome: (event) => void outcomes.push(event) },
      });
      await runner.run();
      await runner.create(harness.campaign('c1'));
      const held = await waitFor(() =>
        outcomes.find((o) => o.recipientKey === x.key && o.state === 'sent'),
      );
      expect(held).toMatchObject({ messageStatus: 'held_for_quality_assessment' });
      expect((await runner.get('c1'))?.run.status).toBe('running');

      const result = await runner.applyStatus(
        statusFor(harness.graph, x.to, 'failed', {
          messageId: held.messageId as string,
          errors: [{ code: 132_015, title: 'Template is paused', message: 'Template is paused' }],
        }),
      );

      expect(result).toMatchObject({ outcome: 'applied', state: 'failed' });
      const halted = await waitForStatus(runner, 'c1', 'halted');
      expect(halted.run.haltReason).toEqual({
        kind: 'error',
        code: 132_015,
        category: 'template',
        message: 'Template is paused',
      });
      const record = (await runner.recipients('c1', { states: ['failed'] })).recipients[0];
      expect(record).toMatchObject({ key: x.key, messageStatus: 'held_for_quality_assessment' });
      expect(acceptedTo(harness.graph).filter((to) => to === x.to)).toHaveLength(1);
    });

    it('fails only the recipient on a failed status whose code does not halt', async () => {
      harness = await startHarness({ throughput: 20, concurrency: 2 });
      const list = recipients(60);
      const x = list[1] as CampaignRecipient;
      harness.setAudience('c1', list);
      const runner = harness.createRunner();
      await runner.run();
      await runner.create(harness.campaign('c1'));
      await waitFor(() => callbackDataFor(harness.graph, x.to));

      await runner.applyStatus(
        statusFor(harness.graph, x.to, 'failed', { errors: [{ code: 131_026 }] }),
      );

      expect((await runner.get('c1'))?.run.status).toBe('running');
      const failed = (await runner.recipients('c1', { states: ['failed'] })).recipients;
      expect(failed).toMatchObject([{ key: x.key, error: { code: 131_026 } }]);
      await runner.cancel('c1');
    });
  });

  describe('pricing hooks', () => {
    it('settles each recipient once: charged on delivery with its pricing, released on failure', async () => {
      harness = await startHarness();
      const list = recipients(10);
      const [r0, r1, r2, r3, , r5] = list as [
        CampaignRecipient,
        CampaignRecipient,
        CampaignRecipient,
        CampaignRecipient,
        CampaignRecipient,
        CampaignRecipient,
      ];
      harness.graph.failNext(
        { kind: 'meta-error', status: 400, code: 131_026 },
        { when: sentTo(r3.to) },
      );
      harness.graph.failNext({ kind: 'drop-connection' }, { when: sentTo(r5.to) });
      harness.setAudience('c1', list);
      const settled: SettleInput[] = [];
      const runner = harness.createRunner({
        hooks: { settle: (input) => void settled.push(input) },
      });
      await runner.run();
      await runner.create(harness.campaign('c1'));
      await waitForStatus(runner, 'c1', 'completed');

      // The send Meta refused releases its recipient at once; the dropped one is unknown
      // and waits; accepted ones wait for their delivery.
      expect(settled.map((s) => [s.recipientKey, s.outcome])).toEqual([[r3.key, 'failed']]);

      const read = { ...PRICING, category: 'utility' };
      const graph = harness.graph;
      await runner.applyStatus(statusFor(graph, r0.to, 'delivered', { pricing: PRICING }));
      await runner.applyStatus(statusFor(graph, r0.to, 'delivered', { pricing: PRICING }));
      await runner.applyStatus(statusFor(graph, r0.to, 'read'));
      await runner.applyStatus(statusFor(graph, r0.to, 'deleted'));
      await runner.applyStatus(statusFor(graph, r1.to, 'read', { pricing: read }));
      await runner.applyStatus(statusFor(graph, r2.to, 'failed', { errors: [{ code: 131_049 }] }));
      // No message id was recorded for the dropped send; its callback data finds it.
      const r5Status = {
        messageId: 'wamid.r5',
        timestamp: '1790000000',
        callbackData: encodeCallbackData({
          campaignId: 'c1',
          runAttempt: 1,
          recipientKey: r5.key as string,
        }),
      };
      await runner.applyStatus({ ...r5Status, status: 'sent' });
      expect(settled).toHaveLength(4);
      await runner.applyStatus({ ...r5Status, status: 'delivered', pricing: PRICING });

      expect(settled.map((s) => [s.recipientKey, s.outcome])).toEqual([
        [r3.key, 'failed'],
        [r0.key, 'delivered'],
        [r1.key, 'delivered'],
        [r2.key, 'failed'],
        [r5.key, 'delivered'],
      ]);
      expect(settled[1]).toMatchObject({ campaignId: 'c1', runAttempt: 1, pricing: PRICING });
      expect(settled[2]).toMatchObject({ pricing: read });
      expect(settled[4]).toMatchObject({ messageId: 'wamid.r5', pricing: PRICING });
      expect(settled[0]?.pricing).toBeUndefined();
      const counters = (await runner.get('c1'))?.counters;
      expect(counters).toMatchObject({ sent: 8, delivered: 3, read: 2, failed: 2, unknown: 0 });
    });

    it('releases every recipient a cancel skips, once each', async () => {
      harness = await startHarness({ throughput: 20, concurrency: 2 });
      harness.setAudience('c1', recipients(60));
      const settled: SettleInput[] = [];
      const runner = harness.createRunner({
        hooks: { settle: (input) => void settled.push(input) },
      });
      await runner.run();
      await runner.create(harness.campaign('c1'));
      await waitFor(() => harness.graph.accepted.length >= 5);

      await runner.cancel('c1');
      await harness.queue.idle();

      const { counters } = (await runner.get('c1')) as Campaign;
      expect(counters.skipped).toBeGreaterThan(0);
      expect(counters.sent + counters.skipped).toBe(counters.queued);
      const released = settled.filter((s) => s.outcome === 'skipped').map((s) => s.recipientKey);
      expect(released).toHaveLength(counters.skipped);
      expect(new Set(released).size).toBe(released.length);
      expect(settled.every((s) => s.outcome === 'skipped')).toBe(true);
    });
  });

  describe('reservations', () => {
    it('halts before the first send when reserve returns false', async () => {
      harness = await startHarness();
      harness.setAudience('c1', recipients(25));
      const reserved: ReserveInput[] = [];
      const runner = harness.createRunner({
        hooks: {
          reserve: (input) => {
            reserved.push(input);
            return false;
          },
        },
      });
      await runner.run();

      const created = await runner.create(harness.campaign('c1'));

      expect(created.run).toMatchObject({
        status: 'halted',
        haltReason: { kind: 'reservation_refused' },
      });
      expect(reserved).toEqual([
        {
          campaignId: 'c1',
          phoneNumberId: harness.graph.phoneNumberId,
          runAttempt: 1,
          count: 25,
        },
      ]);
      await harness.queue.idle();
      expect(harness.graph.requests).toHaveLength(0);
      expect((await runner.get('c1'))?.counters).toMatchObject({ queued: 0, sent: 0 });
    });
  });

  describe('a degraded bucket', () => {
    it('says so in progress events, reports it once, and still completes the run', async () => {
      harness = await startHarness();
      harness.setAudience('c1', recipients(30));
      const closed = new Redis({ lazyConnect: true });
      closed.disconnect();
      const progress: ProgressEvent[] = [];
      const errors: CampaignErrorEvent[] = [];
      const runner = harness.createRunner({
        bucket: new RedisTokenBucket({ connection: closed }),
        progressIntervalMs: 0,
        hooks: {
          onProgress: (event) => void progress.push(event),
          onError: (event) => void errors.push(event),
        },
      });
      await runner.run();
      await runner.create(harness.campaign('c1'));
      await waitForStatus(runner, 'c1', 'completed');

      expect(harness.graph.accepted).toHaveLength(30);
      expect(progress.some((event) => event.degraded)).toBe(true);
      expect(progress.at(-1)).toMatchObject({ status: 'completed', degraded: true });
      expect(errors.filter((e) => e.source === 'bucket')).toHaveLength(1);
    });

    it('reports a healthy bucket as not degraded', async () => {
      harness = await startHarness();
      harness.setAudience('c1', recipients(10));
      const progress: ProgressEvent[] = [];
      const runner = harness.createRunner({
        progressIntervalMs: 0,
        hooks: { onProgress: (event) => void progress.push(event) },
      });
      await runner.run();
      await runner.create(harness.campaign('c1'));
      await waitForStatus(runner, 'c1', 'completed');
      expect(progress.length).toBeGreaterThan(0);
      expect(progress.every((event) => event.degraded === false)).toBe(true);
    });
  });
});

describeWithRedis('CampaignRunner on Redis and BullMQ, with its real parts', () => {
  const scope = useRedisScope();
  let close: Array<() => Promise<unknown>> = [];
  afterEach(async () => {
    await Promise.allSettled(close.map((fn) => fn()));
    close = [];
  });

  it('retries a transient error with growing gaps, then fails the recipient on its last attempt', async () => {
    const s = scope();
    const graph = await startGraph();
    close.push(() => graph.close());
    const list = recipients(20);
    const x = list[6] as CampaignRecipient;
    graph.failNext(
      { kind: 'meta-error', status: 500, code: 131_000, message: 'Something went wrong' },
      { when: sentTo(x.to), times: 10 },
    );
    const requestedAt: number[] = [];
    const logged: typeof fetch = (url, init) => {
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as { to?: string }) : {};
      if (body.to === x.to) requestedAt.push(Date.now());
      return fetch(url, init);
    };
    const runner = new CampaignRunner({
      store: new RedisCampaignStore({ connection: s.redis, prefix: s.prefix }),
      queue: new BullMqCampaignQueue({
        connection: s.redis,
        queueName: s.queueName,
        prefix: s.prefix,
      }),
      bucket: new RedisTokenBucket({ connection: s.redis, prefix: s.prefix }),
      client: clientOptions(graph, { fetch: logged }),
      audience: () => audienceFromArray(list),
      rateLimit: { throughput: 1000 },
      maxAttempts: 3,
    });
    close.push(() => runner.close({ timeoutMs: 2000 }));
    await runner.run();
    await runner.create({
      id: 'c1',
      phoneNumberId: graph.phoneNumberId,
      template: { name: 'offer', language: 'en_US', body: ['Myna'] },
      audience: { list: 'c1' },
    });

    const done = await waitForStatus(runner, 'c1', 'completed', 15_000);

    expect(requestsTo(graph, x.to)).toHaveLength(3);
    const [first, second, third] = requestedAt as [number, number, number];
    // The backoff floor is 1 s, doubling with each failed attempt.
    expect(second - first).toBeGreaterThanOrEqual(1000);
    expect(third - second).toBeGreaterThanOrEqual(2000);
    const failed = (await runner.recipients('c1', { states: ['failed'] })).recipients;
    expect(failed).toMatchObject([
      { key: x.key, reason: 'retries_exhausted', error: { code: 131_000 } },
    ]);
    expect(done.counters).toMatchObject({ queued: 20, sent: 19, failed: 1 });
    const bullQueue = new Queue(s.queueName, { connection: s.redis, prefix: s.prefix });
    expect(await bullQueue.getFailedCount()).toBe(0);
    await bullQueue.close();
  }, 30_000);
});
