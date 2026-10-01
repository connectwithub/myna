import type { Redis } from 'ioredis';
import { beforeEach, describe, expect, it } from 'vitest';
import { CampaignConflictError } from '../src/errors.js';
import { encodeCallbackData, redisKeys } from '../src/ids.js';
import { MemoryCampaignStore, RedisCampaignStore } from '../src/index.js';
import type { CampaignStore } from '../src/store/store.js';
import { describeWithRedis, useRedisScope } from './support/redis.js';
import { storedInput } from './support/store-contract.js';
import { manualClock, sleep } from './support/time.js';

const RETENTION_MS = 600;

interface Subject {
  readonly store: CampaignStore;
  /** Let time pass for the store. */
  elapse(ms: number): Promise<void>;
  /** Redis only: the connection and the store's prefix. */
  readonly redis?: { readonly connection: Redis; readonly prefix: string };
}

/** Every key of the scope, with its value, for comparing before and after. */
async function dumpAll(redis: Redis, prefix: string): Promise<Map<string, string>> {
  const keys: string[] = [];
  let cursor = '0';
  do {
    const [next, found] = await redis.scan(cursor, 'MATCH', `${prefix}:*`, 'COUNT', 500);
    keys.push(...found);
    cursor = next;
  } while (cursor !== '0');
  const dumps = await Promise.all(keys.map((key) => redis.dumpBuffer(key)));
  return new Map(keys.map((key, i) => [key, dumps[i]?.toString('base64') ?? '']));
}

function retentionSuite(subject: () => Subject): void {
  let store: CampaignStore;
  beforeEach(() => {
    store = subject().store;
  });

  async function started(id: string, keys: ReadonlyArray<string> = []): Promise<void> {
    await store.createCampaign(storedInput(id));
    await store.transitionRun(id, { kind: 'start' });
    await store.enqueueRecipients(id, 1, 1, keys);
  }

  async function sent(id: string, key: string, messageId = `wamid.${id}.${key}`): Promise<void> {
    await store.claimRecipient(id, 1, key);
    await store.updateRecipient({ campaignId: id, runAttempt: 1, key, state: 'sent', messageId });
  }

  /** A campaign with one recipient sent, one delivered, one skipped, completed. */
  async function completed(id: string): Promise<void> {
    await started(id, ['a', 'b', 'c']);
    await sent(id, 'a');
    await sent(id, 'b');
    await store.applyStatus({
      messageId: `wamid.${id}.b`,
      status: 'delivered',
      timestamp: '1790000000',
      callbackData: encodeCallbackData({ campaignId: id, runAttempt: 1, recipientKey: 'b' }),
    });
    await store.updateRecipient({ campaignId: id, runAttempt: 1, key: 'c', state: 'skipped' });
    const ended = await store.finishPass(id, 1, 1);
    expect(ended?.completed).toMatchObject({ status: 'completed' });
  }

  /** The keys of a campaign, and the message-index keys of its messages. */
  async function keysOf(id: string, messageIds: ReadonlyArray<string>): Promise<string[]> {
    const redis = subject().redis;
    if (!redis) return [];
    const keys = redisKeys(redis.prefix);
    const all = await dumpAll(redis.connection, redis.prefix);
    return [...all.keys()].filter(
      (key) =>
        key.startsWith(`${keys.campaign(id)}:`) ||
        messageIds.some((mid) => key === keys.message(mid)),
    );
  }

  describe('retention', () => {
    it('gives every key of a completed campaign a time to live of at most the retention', async () => {
      await completed('c1');
      const redis = subject().redis;
      if (redis) {
        const keys = await keysOf('c1', ['wamid.c1.a', 'wamid.c1.b']);
        expect(keys.length).toBeGreaterThanOrEqual(8);
        for (const key of keys) {
          const ttl = await redis.connection.pttl(key);
          expect(ttl, key).toBeGreaterThan(0);
          expect(ttl, key).toBeLessThanOrEqual(RETENTION_MS);
        }
      }
      await subject().elapse(RETENTION_MS - 200);
      expect(await store.getCampaign('c1')).toMatchObject({ run: { status: 'completed' } });
      await subject().elapse(300);
      expect(await store.getCampaign('c1')).toBeUndefined();
      expect(await store.listRecipients('c1')).toEqual({ recipients: [] });
      expect(await keysOf('c1', ['wamid.c1.a', 'wamid.c1.b'])).toEqual([]);
    });

    it('expires a cancelled campaign, including a scheduled one that never ran', async () => {
      await started('c1', ['a', 'b']);
      await sent('c1', 'a');
      await store.transitionRun('c1', { kind: 'cancel' });
      await store.createCampaign(storedInput('c2', Date.now() + 60_000));
      await store.transitionRun('c2', { kind: 'cancel' });
      const redis = subject().redis;
      if (redis) {
        for (const key of [...(await keysOf('c1', ['wamid.c1.a'])), ...(await keysOf('c2', []))]) {
          const ttl = await redis.connection.pttl(key);
          expect(ttl, key).toBeGreaterThan(0);
          expect(ttl, key).toBeLessThanOrEqual(RETENTION_MS);
        }
      }
      await subject().elapse(RETENTION_MS + 100);
      expect(await store.getCampaign('c1')).toBeUndefined();
      expect(await store.getCampaign('c2')).toBeUndefined();
      expect(await store.dueScheduled(Number.MAX_SAFE_INTEGER)).toEqual([]);
    });

    it('expires the keys written after completion with the rest of the campaign', async () => {
      await completed('c1');
      await subject().elapse(200);
      const late = await store.applyStatus({
        messageId: 'wamid.c1.a',
        status: 'read',
        timestamp: '1790000000',
      });
      expect(late).toMatchObject({ outcome: 'applied', state: 'read' });
      const redis = subject().redis;
      if (redis) {
        const keys = await keysOf('c1', ['wamid.c1.a', 'wamid.c1.b']);
        for (const key of keys) {
          const ttl = await redis.connection.pttl(key);
          expect(ttl, key).toBeGreaterThan(0);
          expect(ttl, key).toBeLessThanOrEqual(RETENTION_MS - 150);
        }
      }
      await subject().elapse(RETENTION_MS - 100);
      expect(await store.getCampaign('c1')).toBeUndefined();
      expect(await keysOf('c1', ['wamid.c1.a', 'wamid.c1.b'])).toEqual([]);
      expect(
        await store.applyStatus({ messageId: 'wamid.c1.a', status: 'read', timestamp: '1' }),
      ).toEqual({ outcome: 'parked' });
    });

    it('keeps scheduled, running, paused and halted campaigns for as long as they take', async () => {
      await store.createCampaign(storedInput('is-scheduled', Date.now() + 60_000));
      await started('is-running', ['a']);
      await sent('is-running', 'a');
      await started('is-paused', ['a']);
      await store.transitionRun('is-paused', { kind: 'pause' });
      await started('is-halted', ['a']);
      await store.transitionRun('is-halted', {
        kind: 'halt',
        reason: { kind: 'repeated_failures' },
      });
      await subject().elapse(RETENTION_MS + 100);
      for (const id of ['is-scheduled', 'is-running', 'is-paused', 'is-halted']) {
        expect(await store.getCampaign(id), id).toBeDefined();
      }
      const redis = subject().redis;
      if (redis) {
        for (const id of ['is-scheduled', 'is-running', 'is-paused', 'is-halted']) {
          for (const key of await keysOf(id, [])) {
            expect(await redis.connection.pttl(key), key).toBe(-1);
          }
        }
      }
    });
  });

  describe('purge', () => {
    it('refuses to purge a scheduled, running or paused campaign, and changes nothing', async () => {
      await store.createCampaign(storedInput('s'));
      await started('r', ['a']);
      await started('p', ['a']);
      await store.transitionRun('p', { kind: 'pause' });
      for (const [id, status] of [
        ['s', 'scheduled'],
        ['r', 'running'],
        ['p', 'paused'],
      ] as const) {
        const before = await store.getCampaign(id);
        const error = await store.purge(id).catch((e: unknown) => e);
        expect(error, id).toBeInstanceOf(CampaignConflictError);
        expect(error).toMatchObject({ campaignId: id, status, operation: 'purge' });
        expect(await store.getCampaign(id)).toEqual(before);
      }
    });

    it('removes every key of a completed campaign c1 and none of campaign c10', async () => {
      await completed('c1');
      await started('c10', ['a', 'b']);
      await sent('c10', 'a');
      const redis = subject().redis;
      const before = redis ? await dumpAll(redis.connection, redis.prefix) : undefined;
      const c1Keys = await keysOf('c1', ['wamid.c1.a', 'wamid.c1.b']);
      const c10 = {
        campaign: await store.getCampaign('c10'),
        records: await store.listRecipients('c10'),
      };

      expect(await store.purge('c1')).toBe(true);

      expect(await store.getCampaign('c1')).toBeUndefined();
      expect(await store.getCounters('c1')).toBeUndefined();
      expect(await store.listRecipients('c1')).toEqual({ recipients: [] });
      expect({
        campaign: await store.getCampaign('c10'),
        records: await store.listRecipients('c10'),
      }).toEqual(c10);
      if (redis && before) {
        const after = await dumpAll(redis.connection, redis.prefix);
        const removed = [...before.keys()].filter((key) => !after.has(key)).sort();
        expect(removed).toEqual([...c1Keys].sort());
        for (const [key, value] of after) expect(before.get(key), key).toBe(value);
      }
      for (const messageId of ['wamid.c1.a', 'wamid.c1.b']) {
        expect(await store.applyStatus({ messageId, status: 'read', timestamp: '1' })).toEqual({
          outcome: 'parked',
        });
      }
      expect(
        await store.applyStatus({ messageId: 'wamid.c10.a', status: 'read', timestamp: '1' }),
      ).toMatchObject({ outcome: 'applied', campaignId: 'c10', recipientKey: 'a' });
      expect(await store.purge('c1')).toBe(false);
    });

    it('leaves a message id that another campaign recorded since to that campaign', async () => {
      await started('c1', ['a']);
      await sent('c1', 'a', 'wamid.shared');
      await store.transitionRun('c1', { kind: 'cancel' });
      await started('c10', ['a']);
      await sent('c10', 'a', 'wamid.shared');
      expect(await store.purge('c1')).toBe(true);
      expect(
        await store.applyStatus({ messageId: 'wamid.shared', status: 'delivered', timestamp: '1' }),
      ).toMatchObject({ outcome: 'applied', campaignId: 'c10' });
    });

    it('purges cancelled and halted campaigns, and answers false for one it does not hold', async () => {
      await started('cancelled', ['a']);
      await store.transitionRun('cancelled', { kind: 'cancel' });
      await started('halted', ['a']);
      await store.transitionRun('halted', { kind: 'halt', reason: { kind: 'rate_limited' } });
      expect(await store.purge('cancelled')).toBe(true);
      expect(await store.purge('halted')).toBe(true);
      expect(await store.activeCampaigns()).toEqual([]);
      expect(await store.purge('never')).toBe(false);
      expect(await store.purge('not a valid id')).toBe(false);
    });

    it('lets a purged id be used again from scratch', async () => {
      await completed('c1');
      await store.purge('c1');
      const created = await store.createCampaign(storedInput('c1'));
      expect(created.counters).toMatchObject({ queued: 0, sent: 0 });
      expect(await store.transitionRun('c1', { kind: 'start' })).toMatchObject({ runAttempt: 1 });
      expect(await store.listRecipients('c1')).toEqual({ recipients: [] });
      expect(await store.getCounters('c1')).toMatchObject({ queued: 0, sent: 0 });
    });
  });
}

describe('retention and purge on MemoryCampaignStore', () => {
  let current: Subject;
  beforeEach(() => {
    const clock = manualClock(Date.now());
    current = {
      store: new MemoryCampaignStore({ now: clock.now, retentionMs: RETENTION_MS }),
      elapse: async (ms) => {
        clock.advance(ms);
      },
    };
  });
  retentionSuite(() => current);
});

describeWithRedis('retention and purge on RedisCampaignStore', () => {
  const scope = useRedisScope();
  let current: Subject;
  beforeEach(() => {
    const { redis, prefix } = scope();
    current = {
      store: new RedisCampaignStore({ connection: redis, prefix, retentionMs: RETENTION_MS }),
      elapse: sleep,
      redis: { connection: redis, prefix },
    };
  });
  retentionSuite(() => current);
});
