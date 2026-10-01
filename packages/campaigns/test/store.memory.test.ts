import { describe, expect, it } from 'vitest';
import { MemoryCampaignStore } from '../src/index.js';
import { describeStoreContract, storedInput } from './support/store-contract.js';
import { manualClock } from './support/time.js';

describeStoreContract('MemoryCampaignStore', async (options) => {
  const clock = manualClock(Date.now());
  return {
    store: new MemoryCampaignStore({ ...options, now: clock.now }),
    elapse: async (ms) => {
      clock.advance(ms);
    },
  };
});

describe('MemoryCampaignStore', () => {
  it('stamps times from the clock it is given', async () => {
    const clock = manualClock(1_000_000);
    const store = new MemoryCampaignStore({ now: clock.now });
    const created = await store.createCampaign(storedInput('c1'));
    expect(created.run).toMatchObject({ createdAt: 1_000_000, updatedAt: 1_000_000 });
    clock.advance(500);
    expect(await store.transitionRun('c1', { kind: 'start' })).toMatchObject({
      startedAt: 1_000_500,
      updatedAt: 1_000_500,
    });
  });

  it('keeps completed campaigns for 30 days and parked statuses for 10 minutes by default', async () => {
    const clock = manualClock(0);
    const store = new MemoryCampaignStore({ now: clock.now });
    await store.createCampaign(storedInput('c1'));
    await store.transitionRun('c1', { kind: 'start' });
    await store.enqueueRecipients('c1', 1, 1, ['a']);
    await store.claimRecipient('c1', 1, 'a');
    await store.applyStatus({ messageId: 'wamid.a', status: 'delivered', timestamp: '1' });
    clock.advance(10 * 60 * 1000 - 1);
    const sent = await store.updateRecipient({
      campaignId: 'c1',
      runAttempt: 1,
      key: 'a',
      state: 'sent',
      messageId: 'wamid.a',
    });
    expect(sent?.record.state).toBe('delivered');
    await store.finishPass('c1', 1, 1);
    clock.advance(30 * 24 * 60 * 60 * 1000 - 1);
    expect(await store.getCampaign('c1')).toBeDefined();
    clock.advance(1);
    expect(await store.getCampaign('c1')).toBeUndefined();
  });

  it('refuses keys and ids that could not be stored safely', async () => {
    const store = new MemoryCampaignStore();
    await expect(store.createCampaign(storedInput('bad:id'))).rejects.toThrow(RangeError);
    await store.createCampaign(storedInput('c1'));
    await store.transitionRun('c1', { kind: 'start' });
    await expect(store.enqueueRecipients('c1', 1, 1, ['ok', 'not ok'])).rejects.toThrow(RangeError);
    expect(await store.getCounters('c1')).toMatchObject({ queued: 0 });
  });
});
