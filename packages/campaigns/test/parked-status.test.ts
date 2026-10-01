import type { Redis } from 'ioredis';
import { beforeEach, describe, expect, it } from 'vitest';
import { encodeCallbackData, redisKeys } from '../src/ids.js';
import { MemoryCampaignStore, RedisCampaignStore } from '../src/index.js';
import type { CampaignStore, RecipientUpdate } from '../src/store/store.js';
import type { RecipientRecord, StatusUpdate } from '../src/types.js';
import { describeWithRedis, useRedisScope } from './support/redis.js';
import { storedInput } from './support/store-contract.js';
import { manualClock, sleep } from './support/time.js';

const PARKED_TTL_MS = 300;

interface Subject {
  readonly store: CampaignStore;
  /** Let time pass for the store. */
  elapse(ms: number): Promise<void>;
  /** Everything the store holds, to show that a call wrote nothing. */
  contents(): Promise<unknown>;
  /** Redis only: the connection and the store's prefix. */
  readonly redis?: { readonly connection: Redis; readonly prefix: string };
}

function parkedSuite(subject: () => Subject): void {
  let store: CampaignStore;
  beforeEach(() => {
    store = subject().store;
  });

  async function claimed(id: string, keys: ReadonlyArray<string>): Promise<void> {
    await store.createCampaign(storedInput(id));
    await store.transitionRun(id, { kind: 'start' });
    await store.enqueueRecipients(id, 1, 1, keys);
    for (const key of keys) await store.claimRecipient(id, 1, key);
  }

  const send = (id: string, key: string, change: Partial<RecipientUpdate> = {}) =>
    store.updateRecipient({
      campaignId: id,
      runAttempt: 1,
      key,
      state: 'sent',
      messageId: `wamid.${key}`,
      ...change,
    });

  function status(value: string, extra: Partial<StatusUpdate> = {}): StatusUpdate {
    return { messageId: 'wamid.a', status: value, timestamp: '1790000000', ...extra };
  }

  const callbackData = (id: string, key: string, runAttempt = 1) =>
    encodeCallbackData({ campaignId: id, runAttempt, recipientKey: key });

  async function recordOf(id: string, key: string): Promise<RecipientRecord | undefined> {
    return (await store.listRecipients(id)).recipients.find((r) => r.key === key);
  }

  it('applies a delivered status that names a recipient still being sent, and the send does not move it back', async () => {
    await claimed('c1', ['a']);
    expect(
      await store.applyStatus(status('delivered', { callbackData: callbackData('c1', 'a') })),
    ).toMatchObject({ outcome: 'applied', state: 'delivered', previous: 'sending' });

    const sent = await send('c1', 'a');

    expect(sent).toMatchObject({
      previous: 'delivered',
      record: { state: 'delivered', messageId: 'wamid.a' },
    });
    expect(await store.getCounters('c1')).toMatchObject({
      queued: 1,
      sent: 1,
      delivered: 1,
      read: 0,
    });
  });

  it('counts a read that came without a delivered as delivered and read', async () => {
    await claimed('c1', ['a']);
    await send('c1', 'a');
    await store.applyStatus(status('read', { callbackData: callbackData('c1', 'a') }));
    expect(await store.getCounters('c1')).toMatchObject({ sent: 1, delivered: 1, read: 1 });
    expect(await recordOf('c1', 'a')).toMatchObject({ state: 'read', readAt: 1_790_000_000_000 });
  });

  it('parks a status without callback data for a message id no recipient holds, and applies it when a send records the id', async () => {
    await claimed('c1', ['a', 'b']);
    expect(await store.applyStatus(status('delivered'))).toEqual({ outcome: 'parked' });
    expect(await recordOf('c1', 'a')).toMatchObject({ state: 'sending' });

    expect(await send('c1', 'b', { messageId: 'wamid.b' })).toMatchObject({
      record: { state: 'sent' },
    });
    const sent = await send('c1', 'a');

    expect(sent).toMatchObject({
      previous: 'sending',
      record: { state: 'delivered', messageId: 'wamid.a' },
    });
    expect(await store.getCounters('c1')).toMatchObject({ sent: 2, delivered: 1 });
    const again = await store.applyStatus(status('delivered'));
    expect(again).toMatchObject({ outcome: 'unchanged', recipientKey: 'a' });
  });

  it('applies several parked statuses of one message by rank, whatever order they came in', async () => {
    await claimed('c1', ['a']);
    for (const value of ['read', 'sent', 'delivered', 'played']) {
      expect(await store.applyStatus(status(value, { timestamp: '1790000123' }))).toEqual({
        outcome: 'parked',
      });
    }
    const sent = await send('c1', 'a');
    expect(sent?.record).toMatchObject({ state: 'read', readAt: 1_790_000_123_000 });
    expect(await store.getCounters('c1')).toMatchObject({ sent: 1, delivered: 1, read: 1 });
  });

  it('records a parked failed status with its error once the send records the id', async () => {
    await claimed('c1', ['a']);
    await store.applyStatus(
      status('failed', { errors: [{ code: 131049, title: 'Not delivered' }] }),
    );
    const sent = await send('c1', 'a');
    expect(sent?.record).toMatchObject({
      state: 'failed',
      reason: 'status_failed',
      error: { code: 131049, category: 'recipient', message: 'Not delivered' },
    });
    expect(await store.getCounters('c1')).toMatchObject({ sent: 0, failed: 1 });
  });

  it('settles parked statuses when a status with callback data gives an unknown recipient its message id', async () => {
    await claimed('c1', ['a']);
    await store.updateRecipient({
      campaignId: 'c1',
      runAttempt: 1,
      key: 'a',
      state: 'unknown',
      reason: 'delivery_unknown',
    });
    expect(await store.applyStatus(status('read'))).toEqual({ outcome: 'parked' });
    const result = await store.applyStatus(
      status('sent', { callbackData: callbackData('c1', 'a') }),
    );
    expect(result).toMatchObject({ outcome: 'applied', previous: 'unknown', state: 'read' });
    expect(await store.getCounters('c1')).toMatchObject({
      unknown: 0,
      sent: 1,
      delivered: 1,
      read: 1,
    });
  });

  it('drops a parked status after its time to live', async () => {
    await claimed('c1', ['a']);
    await store.applyStatus(status('read'));
    await subject().elapse(PARKED_TTL_MS + 100);
    const sent = await send('c1', 'a');
    expect(sent?.record.state).toBe('sent');
    expect(await store.getCounters('c1')).toMatchObject({ sent: 1, delivered: 0, read: 0 });
    const redis = subject().redis;
    if (redis) {
      const keys = redisKeys(redis.prefix);
      expect(await redis.connection.exists(keys.parked('wamid.a'))).toBe(0);
    }
  });

  it('keeps a parked status no longer than its time to live, even when it is never claimed', async () => {
    await claimed('c1', ['a']);
    await store.applyStatus(status('read'));
    const redis = subject().redis;
    if (redis) {
      const ttl = await redis.connection.pttl(redisKeys(redis.prefix).parked('wamid.a'));
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(PARKED_TTL_MS);
    }
    await subject().elapse(PARKED_TTL_MS + 100);
    if (redis)
      expect(await redis.connection.exists(redisKeys(redis.prefix).parked('wamid.a'))).toBe(0);
  });

  it('ignores foreign callback data and campaigns, attempts or recipients it does not hold, writing nothing', async () => {
    await claimed('c1', ['a']);
    await send('c1', 'a');
    const before = await subject().contents();
    const ignored: StatusUpdate[] = [
      status('delivered', { callbackData: 'order-42' }),
      status('delivered', { callbackData: '' }),
      status('delivered', { callbackData: 'mc2|c1|1|a' }),
      status('delivered', { callbackData: 'mc1|c1|1|a|extra' }),
      status('delivered', { callbackData: 'mc1|bad:id|1|a' }),
      status('delivered', { callbackData: callbackData('c9', 'a') }),
      status('delivered', { callbackData: callbackData('c1', 'a', 2) }),
      status('delivered', { callbackData: callbackData('c1', 'zz') }),
    ];
    for (const update of ignored) {
      expect(await store.applyStatus(update), update.callbackData).toEqual({ outcome: 'ignored' });
    }
    expect(await subject().contents()).toEqual(before);
  });
}

describe('parked statuses on MemoryCampaignStore', () => {
  let current: Subject;
  beforeEach(() => {
    const clock = manualClock();
    const store = new MemoryCampaignStore({ now: clock.now, parkedStatusTtlMs: PARKED_TTL_MS });
    current = {
      store,
      elapse: async (ms) => {
        clock.advance(ms);
      },
      contents: async () => ({
        campaign: await store.getCampaign('c1'),
        records: await store.listRecipients('c1'),
      }),
    };
  });
  parkedSuite(() => current);
});

describeWithRedis('parked statuses on RedisCampaignStore', () => {
  const scope = useRedisScope();
  let current: Subject;
  beforeEach(() => {
    const { redis, prefix, ownKeys } = scope();
    current = {
      store: new RedisCampaignStore({
        connection: redis,
        prefix,
        parkedStatusTtlMs: PARKED_TTL_MS,
      }),
      elapse: sleep,
      contents: async () => {
        const keys = await ownKeys();
        const dumps = await Promise.all(keys.map((key) => redis.dumpBuffer(key)));
        return keys.map((key, i) => [key, dumps[i]?.toString('base64')]);
      },
      redis: { connection: redis, prefix },
    };
  });
  parkedSuite(() => current);
});
