import { MynaError } from '@mynakit/cloud-api';
import type { Redis } from 'ioredis';
import { describe, expect, it } from 'vitest';
import { encodeCallbackData, redisKeys } from '../src/ids.js';
import { RedisCampaignStore } from '../src/index.js';
import { countsOf } from '../src/status.js';
import type { CampaignCounters, RecipientRecord, StatusUpdate } from '../src/types.js';
import { describeWithRedis, redisUrl, useRedisScope } from './support/redis.js';
import { describeStoreContract, expectInvariants, storedInput } from './support/store-contract.js';
import { manualClock, sleep } from './support/time.js';

describeWithRedis('RedisCampaignStore on Redis', () => {
  const scope = useRedisScope();

  describeStoreContract('RedisCampaignStore', async (options) => ({
    store: new RedisCampaignStore({
      connection: scope().redis,
      prefix: scope().prefix,
      ...options,
    }),
    elapse: sleep,
  }));

  function storeOn(connection: Redis = scope().redis, now?: () => number): RedisCampaignStore {
    return new RedisCampaignStore({
      connection,
      prefix: scope().prefix,
      ...(now ? { now } : {}),
    });
  }

  async function started(store: RedisCampaignStore, id: string, keys: ReadonlyArray<string>) {
    await store.createCampaign(storedInput(id));
    await store.transitionRun(id, { kind: 'start' });
    await store.enqueueRecipients(id, 1, 1, keys);
  }

  function status(id: string, key: string, value: string, messageId = `wamid.${id}.${key}`) {
    return {
      messageId,
      status: value,
      timestamp: '1790000000',
      callbackData: encodeCallbackData({ campaignId: id, runAttempt: 1, recipientKey: key }),
    } satisfies StatusUpdate;
  }

  async function allRecords(store: RedisCampaignStore, id: string): Promise<RecipientRecord[]> {
    const records: RecipientRecord[] = [];
    let cursor: string | undefined;
    do {
      const page = await store.listRecipients(id, { limit: 1000, cursor });
      records.push(...page.recipients);
      cursor = page.cursor;
    } while (cursor !== undefined);
    return records;
  }

  /** The counters the records add up to. */
  function countedFrom(records: ReadonlyArray<RecipientRecord>): Record<string, number> {
    const totals: Record<string, number> = {};
    for (const record of records) {
      for (const [name, value] of Object.entries(countsOf(record))) {
        totals[name] = (totals[name] ?? 0) + value;
      }
    }
    return totals;
  }

  async function expectCountersMatchRecords(store: RedisCampaignStore, id: string) {
    const counters = (await store.getCounters(id)) as CampaignCounters;
    expectInvariants(counters);
    expect(counters).toEqual(countedFrom(await allRecords(store, id)));
  }

  const keys = (n: number) => Array.from({ length: n }, (_, i) => `r${i}`);

  describe('concurrency', () => {
    it('gives exactly one claimed to twenty claims from twenty separate connections', async () => {
      await started(storeOn(), 'c1', ['a']);
      const stores = Array.from({ length: 20 }, () => storeOn(scope().connect()));
      const results = await Promise.all(stores.map((s) => s.claimRecipient('c1', 1, 'a')));
      expect(results.filter((r) => r.outcome === 'claimed')).toHaveLength(1);
      expect(results.filter((r) => r.outcome === 'in-flight')).toHaveLength(19);
    });

    it('keeps the counters consistent through 200 concurrent recipient changes and statuses', async () => {
      const store = storeOn();
      await started(store, 'c1', keys(50));
      for (const key of keys(50)) await store.claimRecipient('c1', 1, key);
      const stores = Array.from({ length: 4 }, () => storeOn(scope().connect()));
      const operations = keys(50).flatMap((key, i) => {
        const s = stores[i % stores.length] as RedisCampaignStore;
        const failing = i % 5 === 0;
        return [
          () =>
            s.updateRecipient({
              campaignId: 'c1',
              runAttempt: 1,
              key,
              state: 'sent',
              messageId: `wamid.c1.${key}`,
            }),
          () => s.applyStatus(status('c1', key, failing ? 'failed' : 'delivered')),
          () => s.applyStatus(status('c1', key, 'read')),
          () => s.applyStatus(status('c1', key, 'delivered')),
        ];
      });
      expect(operations).toHaveLength(200);
      await Promise.all(operations.map((operation) => operation()));

      const counters = await store.getCounters('c1');
      expect(counters).toMatchObject({ queued: 50, unknown: 0, skipped: 0 });
      expect((counters?.sent ?? 0) + (counters?.failed ?? 0)).toBe(50);
      await expectCountersMatchRecords(store, 'c1');
    });

    it('lets exactly one of twenty concurrent writers end a rate-limit pause', async () => {
      const store = storeOn();
      await started(store, 'c1', []);
      await store.transitionRun('c1', { kind: 'pause-for-limit', resumeAt: 1000 });
      const stores = Array.from({ length: 20 }, () => storeOn(scope().connect()));
      const results = await Promise.all(
        stores.map((s) => s.transitionRun('c1', { kind: 'end-limit-pause', resumeAt: 1000 })),
      );
      expect(results.filter((r) => r !== null)).toHaveLength(1);
      expect((await store.getCampaign('c1'))?.run).toMatchObject({
        status: 'running',
        limitPauses: 1,
      });
    });

    it('keeps a failure streak raised while a run transition races it', async () => {
      const store = storeOn();
      await started(store, 'c1', keys(20));
      for (const key of keys(20)) await store.claimRecipient('c1', 1, key);
      const other = storeOn(scope().connect());
      await Promise.all([
        ...keys(20).map((key) =>
          store.updateRecipient({
            campaignId: 'c1',
            runAttempt: 1,
            key,
            state: 'failed',
            reason: 'rejected',
            countsTowardBreaker: true,
          }),
        ),
        other.transitionRun('c1', { kind: 'set-total', runAttempt: 1, pass: 1, total: 20 }),
        other.transitionRun('c1', { kind: 'pause' }),
      ]);
      expect((await store.getCampaign('c1'))?.run).toMatchObject({
        status: 'paused',
        total: 20,
        failureStreak: 20,
      });
    });
  });

  describe('statuses before the send record', () => {
    it('parks a status under its message id with a time to live, and settles it when the send records the id', async () => {
      const { redis, prefix } = scope();
      const store = new RedisCampaignStore({ connection: redis, prefix, parkedStatusTtlMs: 5000 });
      const keysOf = redisKeys(prefix);
      await started(store, 'c1', ['a']);
      await store.claimRecipient('c1', 1, 'a');

      const parked = { messageId: 'wamid.p', status: 'read', timestamp: '1790000000' };
      expect(await store.applyStatus(parked)).toEqual({ outcome: 'parked' });
      expect(await store.applyStatus({ ...parked, status: 'delivered' })).toEqual({
        outcome: 'parked',
      });
      const ttl = await redis.pttl(keysOf.parked('wamid.p'));
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(5000);

      const sent = await store.updateRecipient({
        campaignId: 'c1',
        runAttempt: 1,
        key: 'a',
        state: 'sent',
        messageId: 'wamid.p',
      });

      expect(sent?.record).toMatchObject({
        state: 'read',
        messageId: 'wamid.p',
        readAt: 1_790_000_000_000,
      });
      expect(await store.getCounters('c1')).toMatchObject({ sent: 1, delivered: 1, read: 1 });
      expect(await redis.exists(keysOf.parked('wamid.p'))).toBe(0);
      expect(await redis.get(keysOf.message('wamid.p'))).toBe('c1|1|a');
      await expectCountersMatchRecords(store, 'c1');
    });

    it('applies a status that arrives while its message id is being recorded exactly once', async () => {
      const store = storeOn();
      await started(store, 'c1', keys(40));
      for (const key of keys(40)) await store.claimRecipient('c1', 1, key);
      const other = storeOn(scope().connect());
      await Promise.all(
        keys(40).flatMap((key) => [
          store.updateRecipient({
            campaignId: 'c1',
            runAttempt: 1,
            key,
            state: 'sent',
            messageId: `wamid.${key}`,
          }),
          other.applyStatus({
            messageId: `wamid.${key}`,
            status: 'delivered',
            timestamp: '1790000000',
          }),
        ]),
      );
      expect(await store.getCounters('c1')).toMatchObject({ queued: 40, sent: 40, delivered: 40 });
      await expectCountersMatchRecords(store, 'c1');
    });
  });

  describe('records', () => {
    it('keeps text, message ids and pricing exactly as given', async () => {
      const store = storeOn();
      await started(store, 'c1', ['a', 'b']);
      await store.claimRecipient('c1', 1, 'a');
      const messageId = 'wamid.HBgLMTU1NTAwMDEyMzQVAgARGBI5QTNDQTVCM0Q0Q0Q2RTY3RTcA/+=';
      const error = {
        code: 131000,
        category: 'transient' as const,
        message: 'Não entregue ✓ 🚀 "quoted" \\ /',
      };
      await store.updateRecipient({
        campaignId: 'c1',
        runAttempt: 1,
        key: 'a',
        state: 'retrying',
        error,
      });
      await store.claimRecipient('c1', 1, 'a');
      await store.updateRecipient({
        campaignId: 'c1',
        runAttempt: 1,
        key: 'a',
        state: 'sent',
        messageId,
      });
      const pricing = {
        billable: false,
        type: 'free_entry_point',
        category: 'marketing',
        extra: { tiers: 'ü' },
      };
      const result = await store.applyStatus({
        ...status('c1', 'a', 'delivered', messageId),
        pricing,
      });
      expect(result.record).toMatchObject({ messageId, error, pricing, state: 'delivered' });
      const listed = (await store.listRecipients('c1')).recipients.find((r) => r.key === 'a');
      expect(listed).toEqual(result.record);
      expect(
        await store.applyStatus({ messageId, status: 'read', timestamp: '1790000000' }),
      ).toMatchObject({ outcome: 'applied', recipientKey: 'a' });
    });
  });

  describe('keys', () => {
    it('keeps every key under the prefix, and every campaign key under the campaign, through a full run', async () => {
      const { prefix, ownKeys } = scope();
      const store = storeOn();
      await started(store, 'c1', ['a', 'b', 'c', 'd']);
      await store.createCampaign(storedInput('c2', Date.now() + 60_000));
      await store.claimRecipient('c1', 1, 'a');
      await store.updateRecipient({
        campaignId: 'c1',
        runAttempt: 1,
        key: 'a',
        state: 'sent',
        messageId: 'wamid.a',
      });
      await store.applyStatus(status('c1', 'a', 'delivered', 'wamid.a'));
      await store.claimRecipient('c1', 1, 'b');
      await store.updateRecipient({
        campaignId: 'c1',
        runAttempt: 1,
        key: 'b',
        state: 'unknown',
        reason: 'delivery_unknown',
      });
      await store.applyStatus({
        messageId: 'wamid.elsewhere',
        status: 'sent',
        timestamp: '1790000000',
      });
      await store.updateRecipient({
        campaignId: 'c1',
        runAttempt: 1,
        key: 'c',
        state: 'skipped',
        reason: 'cancelled',
      });
      await store.claimRecipient('c1', 1, 'd');
      await store.updateRecipient({
        campaignId: 'c1',
        runAttempt: 1,
        key: 'd',
        state: 'failed',
        reason: 'rejected',
      });
      const ended = await store.finishPass('c1', 1, 1);
      expect(ended?.completed).toMatchObject({ status: 'completed' });

      const all = await ownKeys();
      expect(all.length).toBeGreaterThan(0);
      for (const key of all) expect(key.startsWith(`${prefix}:`), key).toBe(true);
      const shared = [
        `${prefix}:scheduled`,
        `${prefix}:active`,
        `${prefix}:message:`,
        `${prefix}:parked:`,
      ];
      const campaignKeys = all.filter((key) => !shared.some((s) => key.startsWith(s)));
      for (const key of campaignKeys) {
        expect(key.startsWith(`${prefix}:c1:`) || key.startsWith(`${prefix}:c2:`), key).toBe(true);
      }
      expect(campaignKeys.some((key) => key.startsWith(`${prefix}:c1:`))).toBe(true);
    });

    it('refuses a connection that adds its own key prefix', () => {
      expect(() => new RedisCampaignStore({ connection: { keyPrefix: 'x:' } })).toThrow(RangeError);
      const prefixed = scope().connect({ keyPrefix: 'x:' });
      expect(() => new RedisCampaignStore({ connection: prefixed })).toThrow(RangeError);
    });
  });

  describe('scripts and connections', () => {
    it('loads its scripts again after Redis forgets them', async () => {
      const { redis } = scope();
      const store = storeOn();
      await started(store, 'c1', ['a', 'b']);
      // Server-wide, so other tests' clients see it too: once is enough, and
      // every ioredis client recovers from a single flush.
      await redis.script('FLUSH');
      expect(await store.claimRecipient('c1', 1, 'a')).toMatchObject({ outcome: 'claimed' });
      expect(await store.claimRecipient('c1', 1, 'b')).toMatchObject({ outcome: 'claimed' });
      expect(await store.getCounters('c1')).toMatchObject({ queued: 2 });
    });

    it('opens its own connection from a URL and closes it', async () => {
      const store = new RedisCampaignStore({
        connection: redisUrl as string,
        prefix: scope().prefix,
      });
      await store.createCampaign(storedInput('c1'));
      expect(await store.getCampaign('c1')).toMatchObject({ run: { status: 'scheduled' } });
      await store.close();
      await store.close();
      const error = await store.getCampaign('c1').catch((e: unknown) => e);
      expect(error).toBeInstanceOf(MynaError);
      expect(error).toMatchObject({ retryable: false });
    });

    it('fails at once with a MynaError when the connection it was given is closed', async () => {
      const connection = scope().connect();
      const store = storeOn(connection);
      await store.createCampaign(storedInput('c1'));
      await connection.quit();
      const started = Date.now();
      for (const call of [
        () => store.getCampaign('c1'),
        () => store.transitionRun('c1', { kind: 'start' }),
        () => store.claimRecipient('c1', 1, 'a'),
        () => store.applyStatus({ messageId: 'wamid.x', status: 'sent', timestamp: '1' }),
        () => store.dueScheduled(Date.now()),
        () => store.purge('c1'),
      ]) {
        await expect(call()).rejects.toBeInstanceOf(MynaError);
      }
      expect(Date.now() - started).toBeLessThan(1000);
      // The connection belongs to its owner: closing the store leaves it as it is.
      await store.close();
    });
  });

  describe('time', () => {
    it('stamps runs and records with Redis TIME by default', async () => {
      const { redis } = scope();
      const store = storeOn();
      const [seconds] = await redis.time();
      const created = await store.createCampaign(storedInput('c1'));
      expect(created.run.createdAt).toBeGreaterThanOrEqual(Number(seconds) * 1000);
      expect(created.run.createdAt).toBeLessThan((Number(seconds) + 5) * 1000);
    });

    it('stamps runs and records with the clock it is given', async () => {
      const clock = manualClock(1_000_000);
      const store = storeOn(scope().redis, clock.now);
      const created = await store.createCampaign(storedInput('c1'));
      expect(created.run).toMatchObject({ createdAt: 1_000_000, updatedAt: 1_000_000 });
      clock.advance(500);
      expect(await store.transitionRun('c1', { kind: 'start' })).toMatchObject({
        startedAt: 1_000_500,
        updatedAt: 1_000_500,
      });
      await store.enqueueRecipients('c1', 1, 1, ['a']);
      clock.advance(250);
      const claim = await store.claimRecipient('c1', 1, 'a');
      expect(claim).toMatchObject({ record: { claimedAt: 1_000_750, updatedAt: 1_000_750 } });
      expect((await store.staleClaims('c1', 1_000_751)).map((r) => r.key)).toEqual(['a']);
      expect(await store.staleClaims('c1', 1_000_750)).toEqual([]);
    });
  });
});

describe('RedisCampaignStore without Redis', () => {
  /** A stand-in connection whose scripts answer NOSCRIPT a number of times, then succeed. */
  function forgetful(misses: number) {
    const calls = { count: 0 };
    const connection: Record<string, unknown> = {
      options: {},
      status: 'ready',
      sendCommand() {},
      defineCommand(name: string) {
        connection[name] = async () => {
          calls.count += 1;
          if (calls.count <= misses)
            throw new Error('NOSCRIPT No matching script. Please use EVAL.');
          return '{}';
        };
      },
    };
    return { connection: connection as unknown as Redis, calls };
  }

  it('sends a script again while Redis answers that it does not hold it', async () => {
    const { connection, calls } = forgetful(3);
    const store = new RedisCampaignStore({ connection });
    expect(await store.getCampaign('c1')).toBeUndefined();
    expect(calls.count).toBe(4);
  });

  it('gives up with a MynaError when Redis keeps forgetting a script', async () => {
    const { connection, calls } = forgetful(Number.POSITIVE_INFINITY);
    const store = new RedisCampaignStore({ connection });
    const error = await store.getCampaign('c1').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MynaError);
    expect(error).toMatchObject({ retryable: true, message: expect.stringContaining('NOSCRIPT') });
    expect(calls.count).toBe(5);
  });

  it('fails with a MynaError, without hanging, when Redis cannot be reached', async () => {
    const store = new RedisCampaignStore({
      connection: {
        host: '127.0.0.1',
        port: 1,
        retryStrategy: () => null,
        maxRetriesPerRequest: 0,
      },
    });
    const error = await store.getCampaign('c1').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MynaError);
    await store.close();
  });

  it('refuses a key prefix that could widen a key pattern', () => {
    expect(
      () => new RedisCampaignStore({ connection: { lazyConnect: true }, prefix: 'my*prefix' }),
    ).toThrow(RangeError);
  });

  it('refuses durations that are not positive', () => {
    for (const retentionMs of [0, -1, Number.NaN]) {
      expect(
        () => new RedisCampaignStore({ connection: { lazyConnect: true }, retentionMs }),
      ).toThrow(RangeError);
    }
  });
});
