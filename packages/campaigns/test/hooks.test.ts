import { CloudApiClient, type Pricing } from '@mynakit/cloud-api';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  type Campaign,
  type CampaignErrorEvent,
  type CampaignHooks,
  type CampaignRunnerOptions,
  MemoryCampaignStore,
  type RecipientRecord,
  type RecipientState,
  type SettleInput,
} from '../src/index.js';
import { type RecipientChangeEvent, resolveRunnerOptions } from '../src/internal/contracts.js';
import { createRecipientEvents, settleOutcome } from '../src/recipient-events.js';
import { createSendStep } from '../src/sender.js';
import { clientOptions, type FakeGraphApi, sentTo, startGraph } from './support/fake-graph.js';
import { recipient } from './support/harness.js';

const campaign = { id: 'c1', phoneNumberId: '100000000000001', tenantId: 'acme' };
const pricing: Pricing = {
  billable: true,
  pricing_model: 'PMP',
  type: 'regular',
  category: 'marketing',
};

function record(state: RecipientState, extra: Partial<RecipientRecord> = {}): RecipientRecord {
  return { campaignId: 'c1', runAttempt: 1, key: 'r1', state, pass: 1, updatedAt: 1, ...extra };
}

function change(
  previous: RecipientState | null,
  state: RecipientState,
  extra: Partial<RecipientChangeEvent> = {},
): RecipientChangeEvent {
  return { campaign, previous, record: record(state), source: 'status', ...extra };
}

function events(hooks: CampaignHooks, hookTimeoutMs = 100) {
  return createRecipientEvents({ options: { hooks, hookTimeoutMs } });
}

describe('recipient events', () => {
  it('tell onRecipientOutcome about every change', async () => {
    const onRecipientOutcome = vi.fn();
    const error = new Error('lost');
    await events({ onRecipientOutcome }).changed({
      campaign,
      previous: 'sending',
      record: record('unknown', { reason: 'delivery_unknown' }),
      source: 'send',
      decision: { action: 'delivery-unknown', breaker: false },
      error,
    });
    await events({ onRecipientOutcome }).changed({
      campaign: { id: 'c2', phoneNumberId: '1' },
      previous: 'sending',
      record: record('sent', { messageId: 'wamid.1', messageStatus: 'accepted' }),
      source: 'send',
    });
    expect(onRecipientOutcome.mock.calls.map(([event]) => event)).toEqual([
      {
        campaignId: 'c1',
        tenantId: 'acme',
        runAttempt: 1,
        recipientKey: 'r1',
        previous: 'sending',
        state: 'unknown',
        source: 'send',
        reason: 'delivery_unknown',
        decision: { action: 'delivery-unknown', breaker: false },
        error,
      },
      {
        campaignId: 'c2',
        runAttempt: 1,
        recipientKey: 'r1',
        previous: 'sending',
        state: 'sent',
        source: 'send',
        messageId: 'wamid.1',
        messageStatus: 'accepted',
      },
    ]);
  });

  it.each<[RecipientState | null, RecipientState, SettleInput['outcome'] | undefined]>([
    [null, 'skipped', 'skipped'],
    ['queued', 'skipped', 'skipped'],
    ['retrying', 'skipped', 'skipped'],
    ['sending', 'failed', 'failed'],
    ['sent', 'failed', 'failed'],
    ['unknown', 'failed', 'failed'],
    ['sent', 'delivered', 'delivered'],
    ['sent', 'read', 'delivered'],
    ['sent', 'deleted', 'delivered'],
    ['sending', 'delivered', 'delivered'],
    ['unknown', 'read', 'delivered'],
    ['sending', 'sent', undefined],
    ['unknown', 'sent', undefined],
    ['sending', 'unknown', undefined],
    ['sending', 'retrying', undefined],
    ['delivered', 'read', undefined],
    ['delivered', 'deleted', undefined],
    ['read', 'deleted', undefined],
  ])('settle %s → %s as %s', (previous, next, outcome) => {
    expect(settleOutcome(previous, next)).toBe(outcome);
  });

  it('charge on delivery with the status pricing, or else the last recorded pricing', async () => {
    const settle = vi.fn();
    const older: Pricing = { ...pricing, category: 'utility' };
    await events({ settle }).changed(
      change('sent', 'delivered', {
        pricing,
        record: record('delivered', { messageId: 'wamid.1', pricing: older }),
      }),
    );
    await events({ settle }).changed(
      change('sent', 'read', { record: record('read', { messageId: 'wamid.2', pricing: older }) }),
    );
    expect(settle.mock.calls.map(([input]) => input)).toEqual([
      {
        campaignId: 'c1',
        tenantId: 'acme',
        phoneNumberId: '100000000000001',
        runAttempt: 1,
        recipientKey: 'r1',
        outcome: 'delivered',
        messageId: 'wamid.1',
        pricing,
      },
      {
        campaignId: 'c1',
        tenantId: 'acme',
        phoneNumberId: '100000000000001',
        runAttempt: 1,
        recipientKey: 'r1',
        outcome: 'delivered',
        messageId: 'wamid.2',
        pricing: older,
      },
    ]);
  });

  it('settle each recipient once along its way, and never while it is unknown', async () => {
    const settle = vi.fn();
    const recipientEvents = events({ settle });
    const path: Array<[RecipientState | null, RecipientState]> = [
      [null, 'queued'],
      ['queued', 'sending'],
      ['sending', 'unknown'],
      ['unknown', 'sent'],
      ['sent', 'delivered'],
      ['delivered', 'read'],
      ['read', 'deleted'],
    ];
    for (const [previous, next] of path) await recipientEvents.changed(change(previous, next));
    expect(settle).toHaveBeenCalledTimes(1);
    expect(settle.mock.calls[0]?.[0]).toMatchObject({ outcome: 'delivered' });
  });

  it('release a recipient that failed or was skipped', async () => {
    const settle = vi.fn();
    await events({ settle }).changed(change('sending', 'failed', { source: 'send' }));
    await events({ settle }).changed(change('queued', 'skipped', { source: 'run' }));
    expect(settle.mock.calls.map(([input]) => input.outcome)).toEqual(['failed', 'skipped']);
  });

  it('never fail on hooks that throw or never settle, and report each to onError', async () => {
    const errors: CampaignErrorEvent[] = [];
    const hooks: CampaignHooks = {
      onRecipientOutcome: () => {
        throw new Error('outcome hook broke');
      },
      settle: () => new Promise<void>(() => {}),
      onError: (event) => void errors.push(event),
    };
    const started = Date.now();
    await expect(events(hooks).changed(change('sending', 'failed'))).resolves.toBeUndefined();
    expect(Date.now() - started).toBeLessThan(1000);
    expect(errors.map((e) => [e.source, e.hook, e.campaignId])).toEqual([
      ['hook', 'onRecipientOutcome', 'c1'],
      ['hook', 'settle', 'c1'],
    ]);
  });

  it('refuse a start only when reserve returns false', async () => {
    const input = { campaignId: 'c1', phoneNumberId: '1', runAttempt: 1, count: 2 };
    const answer = (reserve: NonNullable<CampaignHooks['reserve']>) =>
      events({ reserve }, 20).reserve(input);
    expect(await answer(() => false)).toBe(false);
    expect(await answer(async () => false)).toBe(false);
    expect(await answer(() => true)).toBe(true);
    expect(await answer(() => undefined)).toBe(true);
    expect(
      await answer(() => {
        throw new Error('wallet down');
      }),
    ).toBe(true);
    expect(await answer(() => new Promise<boolean>(() => {}))).toBe(true);
    expect(await events({}, 20).reserve(input)).toBe(true);
  });

  it('pass reserve the audience count', async () => {
    const reserve = vi.fn(() => true);
    const input = {
      campaignId: 'c1',
      tenantId: 'acme',
      phoneNumberId: '1',
      runAttempt: 1,
      count: 1000,
    };
    await events({ reserve }).reserve(input);
    expect(reserve).toHaveBeenCalledWith(input);
  });
});

describe('hooks around a send', () => {
  let graph: FakeGraphApi;

  beforeAll(async () => {
    graph = await startGraph();
  });
  afterAll(() => graph.close());

  async function sendWith(hooks: CampaignHooks, failure?: Parameters<FakeGraphApi['failNext']>[0]) {
    graph.reset();
    const store = new MemoryCampaignStore();
    await store.createCampaign({
      id: 'c1',
      phoneNumberId: graph.phoneNumberId,
      template: { name: 'offer', language: 'en_US', body: ['Myna'] },
      audience: null,
    });
    await store.transitionRun('c1', { kind: 'start' });
    await store.enqueueRecipients('c1', 1, 1, ['r1']);
    const options = resolveRunnerOptions({ hooks, hookTimeoutMs: 100 } as CampaignRunnerOptions);
    const step = createSendStep({
      store,
      limiter: {
        take: async () => ({ granted: true, waitMs: 0, degraded: false }),
        block: async () => {},
      },
      recipients: createRecipientEvents({ options }),
      runs: { changed: async () => {} },
      options,
      report: async () => {},
    });
    const { to } = recipient(1);
    if (failure) graph.failNext(failure, { when: sentTo(to) });
    const result = await step.send({
      job: { campaignId: 'c1', runAttempt: 1, recipientKey: 'r1', to },
      campaign: (await store.getCampaign('c1')) as Campaign,
      client: new CloudApiClient(clientOptions(graph)),
      attempt: { attemptsMade: 0, attempts: 5 },
      signal: new AbortController().signal,
      checkRun: async () => ({
        proceed: true,
        run: ((await store.getCampaign('c1')) as Campaign).run,
      }),
      claim: () => store.claimRecipient('c1', 1, 'r1'),
    });
    const [stored] = (await store.listRecipients('c1')).recipients;
    return { result, record: stored };
  }

  it('releases a recipient Meta refuses, even when the hooks throw or hang', async () => {
    const errors: CampaignErrorEvent[] = [];
    const settle = vi.fn(() => {
      throw new Error('ledger down');
    });
    const { result, record: stored } = await sendWith(
      {
        settle,
        onRecipientOutcome: () => new Promise<void>(() => {}),
        onError: (event) => void errors.push(event),
      },
      { kind: 'meta-error', status: 400, code: 131_026 },
    );
    expect(result).toEqual({ kind: 'done' });
    expect(stored).toMatchObject({ state: 'failed' });
    expect(settle).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'failed', recipientKey: 'r1' }),
    );
    expect(errors.map((e) => e.hook)).toEqual(['onRecipientOutcome', 'settle']);
  });

  it('settles nothing for an accepted send or an unknown one', async () => {
    const settle = vi.fn();
    await sendWith({ settle });
    await sendWith({ settle }, { kind: 'drop-connection' });
    expect(settle).not.toHaveBeenCalled();
  });
});
