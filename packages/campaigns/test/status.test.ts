import { beforeEach, describe, expect, it } from 'vitest';
import { encodeCallbackData } from '../src/ids.js';
import { MemoryCampaignStore, RedisCampaignStore, reduceStatus } from '../src/index.js';
import { addCounters, counterDeltas, RECIPIENT_STATES, ZERO_COUNTERS } from '../src/status.js';
import type { CampaignStore } from '../src/store/store.js';
import type { RecipientRecord, RecipientState, StatusUpdate } from '../src/types.js';
import { describeWithRedis, useRedisScope } from './support/redis.js';
import { expectInvariants, storedInput } from './support/store-contract.js';
import { manualClock } from './support/time.js';

describe('reduceStatus', () => {
  it('keeps a read recipient read when a late sent arrives', () => {
    expect(reduceStatus('read', 'sent')).toBe('read');
  });

  it('leaves a delivered recipient delivered when failed arrives', () => {
    expect(reduceStatus('delivered', 'failed')).toBe('delivered');
    expect(reduceStatus('read', 'failed')).toBe('read');
  });

  it('moves a delivered or read recipient to deleted', () => {
    expect(reduceStatus('delivered', 'deleted')).toBe('deleted');
    expect(reduceStatus('read', 'deleted')).toBe('deleted');
  });

  it('settles a claimed or unknown recipient with any status', () => {
    for (const current of ['sending', 'unknown'] as const) {
      for (const status of ['sent', 'delivered', 'read', 'failed', 'deleted'] as const) {
        expect(reduceStatus(current, status)).toBe(status);
      }
    }
  });

  it('never moves a recipient out of failed, deleted or skipped, or one that was never accepted', () => {
    for (const current of ['queued', 'retrying', 'failed', 'deleted', 'skipped'] as const) {
      for (const status of ['sent', 'delivered', 'read', 'failed', 'deleted']) {
        expect(reduceStatus(current, status), `${current} + ${status}`).toBe(current);
      }
    }
  });

  it('leaves every state unchanged for played and for statuses it does not know', () => {
    for (const current of RECIPIENT_STATES) {
      for (const status of ['played', 'warning', 'SENT', 'Delivered', ' read', '']) {
        expect(reduceStatus(current, status), `${current} + ${status}`).toBe(current);
      }
    }
  });
});

/** Every status a webhook can carry, plus one Meta has not defined. */
const STATUSES = ['sent', 'delivered', 'read', 'failed', 'deleted', 'played', 'something_new'];

function exhaustiveSuite(make: () => CampaignStore): void {
  let store: CampaignStore;
  beforeEach(() => {
    store = make();
  });

  const update = (
    id: string,
    key: string,
    change: { state: 'sent' | 'retrying' | 'failed' | 'unknown' | 'skipped'; messageId?: string },
  ) => store.updateRecipient({ campaignId: id, runAttempt: 1, key, ...change });

  function status(id: string, key: string, value: string): StatusUpdate {
    return {
      messageId: `wamid.${id}.${key}`,
      status: value,
      timestamp: '1790000000',
      callbackData: encodeCallbackData({ campaignId: id, runAttempt: 1, recipientKey: key }),
      ...(value === 'failed' ? { errors: [{ code: 131049, title: 'Not delivered' }] } : {}),
    };
  }

  /** Put key `k` of a started campaign into `state`, through the store's own methods. */
  async function inState(id: string, state: RecipientState): Promise<void> {
    await store.createCampaign(storedInput(id));
    await store.transitionRun(id, { kind: 'start' });
    if (state === 'skipped') {
      await update(id, 'k', { state: 'skipped' });
      return;
    }
    await store.enqueueRecipients(id, 1, 1, ['k']);
    if (state === 'queued') return;
    await store.claimRecipient(id, 1, 'k');
    if (state === 'sending') return;
    if (state === 'retrying' || state === 'failed' || state === 'unknown') {
      await update(id, 'k', { state });
      return;
    }
    await update(id, 'k', { state: 'sent', messageId: `wamid.${id}.k` });
    if (state !== 'sent') await store.applyStatus(status(id, 'k', state));
  }

  async function recordOf(id: string): Promise<RecipientRecord | undefined> {
    return (await store.listRecipients(id)).recipients.find((r) => r.key === 'k');
  }

  it('applies every status to a recipient in every state as reduceStatus says, with the counter deltas of the change', async () => {
    let n = 0;
    for (const current of RECIPIENT_STATES) {
      for (const incoming of STATUSES) {
        n += 1;
        const id = `s${n}`;
        await inState(id, current);
        const before = await recordOf(id);
        const countersBefore = await store.getCounters(id);
        expect(before?.state, `set-up of ${current}`).toBe(current);

        const result = await store.applyStatus(status(id, 'k', incoming));

        const expected = reduceStatus(current, incoming);
        const after = await recordOf(id);
        const label = `${current} + ${incoming}`;
        expect(result, label).toMatchObject({
          outcome: expected === current ? 'unchanged' : 'applied',
          campaignId: id,
          recipientKey: 'k',
          state: expected,
          previous: current,
        });
        expect(after?.state, label).toBe(expected);
        expect(after?.messageId, label).toBe(before?.messageId ?? `wamid.${id}.k`);
        const counters = await store.getCounters(id);
        expect(counters, label).toEqual(
          addCounters(
            countersBefore ?? ZERO_COUNTERS,
            counterDeltas(before ?? null, after ?? null),
          ),
        );
        expectInvariants(counters);
        if (expected === 'failed' && current !== 'failed') {
          expect(after, label).toMatchObject({
            reason: 'status_failed',
            error: { code: 131049, category: 'recipient', message: 'Not delivered' },
          });
        }
      }
    }
  });

  it('changes nothing when any status arrives a second time', async () => {
    let n = 0;
    for (const current of RECIPIENT_STATES) {
      for (const incoming of STATUSES) {
        n += 1;
        const id = `d${n}`;
        await inState(id, current);
        await store.applyStatus(status(id, 'k', incoming));
        const record = await recordOf(id);
        const counters = await store.getCounters(id);
        const again = await store.applyStatus(status(id, 'k', incoming));
        expect(again, `${current} + ${incoming} twice`).toMatchObject({ outcome: 'unchanged' });
        expect(await recordOf(id)).toEqual(record);
        expect(await store.getCounters(id)).toEqual(counters);
      }
    }
  });
}

describe('statuses on MemoryCampaignStore', () => {
  exhaustiveSuite(() => new MemoryCampaignStore({ now: manualClock().now }));
});

describeWithRedis('statuses on RedisCampaignStore', () => {
  const scope = useRedisScope();
  exhaustiveSuite(
    () => new RedisCampaignStore({ connection: scope().redis, prefix: scope().prefix }),
  );
});
