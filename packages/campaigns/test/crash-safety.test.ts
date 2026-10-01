import { afterEach, describe, expect, it } from 'vitest';
import { sendJobId } from '../src/ids.js';
import type {
  Campaign,
  CampaignErrorEvent,
  CampaignRunner,
  CampaignStore,
  MemoryCampaignStore,
  RecipientUpdate,
} from '../src/index.js';
import { acceptedTo, callbackDataFor, payloadOf, requestsTo } from './support/fake-graph.js';
import { type Harness, recipient, recipients, startHarness } from './support/harness.js';
import { sleep, waitFor } from './support/time.js';

/** The store, with every `updateRecipient` for which `fails` returns true rejected. */
function withFailingUpdates(
  store: MemoryCampaignStore,
  fails: (update: RecipientUpdate) => boolean,
): CampaignStore & { readonly refused: RecipientUpdate[] } {
  const refused: RecipientUpdate[] = [];
  return new Proxy(store, {
    get(target, property) {
      if (property === 'refused') return refused;
      if (property === 'updateRecipient') {
        return async (update: RecipientUpdate) => {
          if (fails(update)) {
            refused.push(update);
            throw new Error('The store did not answer');
          }
          return target.updateRecipient(update);
        };
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as unknown as CampaignStore & { readonly refused: RecipientUpdate[] };
}

async function waitForStatus(
  runner: CampaignRunner,
  campaignId: string,
  status: Campaign['run']['status'],
  timeoutMs = 5000,
): Promise<Campaign> {
  return waitFor(
    async () => {
      const campaign = await runner.get(campaignId);
      return campaign?.run.status === status ? campaign : undefined;
    },
    { timeoutMs, message: `${campaignId} to be ${status}` },
  );
}

async function recordOf(harness: Harness, key: string) {
  const page = await harness.store.listRecipients('c1', { limit: 1000 });
  return page.recipients.find((r) => r.key === key);
}

describe('crash safety', () => {
  let harness: Harness;
  afterEach(() => harness.close());

  it('records unknown, never a resend, when the send was accepted but its outcome was not stored', async () => {
    harness = await startHarness();
    harness.setAudience('c1', recipients(10));
    const r7 = recipient(7);
    const store = withFailingUpdates(harness.store, (u) => u.key === 'r7' && u.state === 'sent');
    const errors: CampaignErrorEvent[] = [];
    const runner = harness.createRunner({ store, hooks: { onError: (e) => void errors.push(e) } });
    await runner.run();
    await runner.create(harness.campaign('c1'));
    const done = await waitForStatus(runner, 'c1', 'completed', 10_000);

    expect(store.refused.length).toBeGreaterThanOrEqual(1);
    expect(acceptedTo(harness.graph).filter((to) => to === r7.to)).toHaveLength(1);
    expect(requestsTo(harness.graph, r7.to)).toHaveLength(1);
    expect(await recordOf(harness, 'r7')).toMatchObject({
      state: 'unknown',
      reason: 'found_sending',
    });
    expect(done.counters).toMatchObject({ queued: 10, sent: 9, unknown: 1 });
    expect(errors.some((e) => e.source === 'job' && e.campaignId === 'c1')).toBe(true);

    const accepted = harness.graph.accepted.find((m) => payloadOf(m).to === r7.to);
    const result = await runner.applyStatus({
      messageId: accepted?.id ?? 'wamid.r7',
      status: 'delivered',
      timestamp: String(Math.floor(Date.now() / 1000)),
      callbackData: callbackDataFor(harness.graph, r7.to),
    });
    expect(result).toEqual({
      outcome: 'applied',
      campaignId: 'c1',
      recipientKey: 'r7',
      state: 'delivered',
    });
    expect((await runner.get('c1'))?.counters).toMatchObject({
      sent: 10,
      delivered: 1,
      unknown: 0,
    });
  }, 15_000);

  it('lets a job delivered again while its first delivery is mid-send record unknown without a request', async () => {
    harness = await startHarness();
    harness.setAudience('c1', recipients(10));
    const r5 = recipient(5);
    let held = false;
    let release: () => void = () => {};
    const holding = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runner = harness.createRunner({
      client: {
        ...harness.client,
        fetch: async (input, init) => {
          if (String(init?.body).includes(`"to":"${r5.to}"`)) {
            held = true;
            await holding;
            await sleep(300);
          }
          return fetch(input, init);
        },
      },
    });
    await runner.run();
    await runner.create(harness.campaign('c1'));
    await waitFor(() => held, { message: 'r5 to be in flight' });
    expect(
      harness.queue.stall(sendJobId({ campaignId: 'c1', runAttempt: 1, recipientKey: 'r5' })),
    ).toBe(true);
    await waitFor(async () => (await recordOf(harness, 'r5'))?.state === 'unknown', {
      message: 'the second delivery to record r5 unknown',
    });
    expect(requestsTo(harness.graph, r5.to)).toHaveLength(0);
    // Everything else is done and r5 counts as unknown, so the run completes meanwhile.
    await waitForStatus(runner, 'c1', 'completed');
    release();

    await waitFor(async () => (await recordOf(harness, 'r5'))?.state === 'sent', {
      message: 'the first delivery to record r5 sent',
    });
    expect(requestsTo(harness.graph, r5.to)).toHaveLength(1);
    expect((await runner.get('c1'))?.counters).toMatchObject({ queued: 10, sent: 10, unknown: 0 });
  });

  it('sweeps a claim that outlived its job to unknown on the next tick, and the run completes', async () => {
    harness = await startHarness();
    harness.setAudience('c1', recipients(10));
    const r3 = recipient(3);
    const store = withFailingUpdates(harness.store, (u) => u.key === 'r3' && u.state === 'sent');
    const runner = harness.createRunner({
      store,
      maxAttempts: 1,
      tickMs: 100,
      staleClaimMs: 400,
    });
    await runner.run();
    await runner.create(harness.campaign('c1'));
    await waitFor(async () => (await runner.get('c1'))?.counters.sent === 9, {
      message: 'the other nine',
    });
    await harness.queue.idle();
    const stuck = await recordOf(harness, 'r3');
    expect(stuck).toMatchObject({ state: 'sending' });
    expect((await runner.get('c1'))?.run.status).toBe('running');

    const done = await waitForStatus(runner, 'c1', 'completed');
    expect(Date.now() - (stuck?.claimedAt ?? 0)).toBeGreaterThanOrEqual(400);
    expect(await recordOf(harness, 'r3')).toMatchObject({
      state: 'unknown',
      reason: 'stale_claim',
    });
    expect(requestsTo(harness.graph, r3.to)).toHaveLength(1);
    expect(done.counters).toMatchObject({ queued: 10, sent: 9, unknown: 1 });
  });
});
