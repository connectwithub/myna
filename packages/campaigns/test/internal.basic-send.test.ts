import { CloudApiClient } from '@mynakit/cloud-api';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type Campaign,
  type CampaignRunnerOptions,
  MemoryCampaignStore,
  type RunState,
} from '../src/index.js';
import {
  createBasicRecipientEvents,
  createBasicSendStep,
  unlimitedLimiter,
} from '../src/internal/basic-send.js';
import {
  type RecipientChangeEvent,
  type RecipientEvents,
  type RunCheck,
  type RunEvents,
  resolveRunnerOptions,
  type SendJobData,
  type SendStepInput,
} from '../src/internal/contracts.js';
import {
  clientOptions,
  type FakeGraphApi,
  payloadOf,
  sentTo,
  startGraph,
} from './support/fake-graph.js';

describe('the minimal send step', () => {
  let graph: FakeGraphApi;
  let client: CloudApiClient;
  let store: MemoryCampaignStore;
  let campaign: Campaign;
  let changes: RecipientChangeEvent[];
  let runChanges: Array<[string, string, RunState]>;

  beforeAll(async () => {
    graph = await startGraph();
    client = new CloudApiClient(clientOptions(graph));
  });
  afterAll(() => graph.close());

  beforeEach(async () => {
    graph.reset();
    store = new MemoryCampaignStore();
    await store.createCampaign({
      id: 'c1',
      phoneNumberId: graph.phoneNumberId,
      template: { name: 'offer', language: 'en_US', body: ['Myna'] },
      audience: null,
    });
    await store.transitionRun('c1', { kind: 'start' });
    await store.enqueueRecipients('c1', 1, 1, ['r1', 'r2']);
    campaign = (await store.getCampaign('c1')) as Campaign;
    changes = [];
    runChanges = [];
  });

  function step() {
    const recipients: RecipientEvents = {
      changed: async (event) => void changes.push(event),
      reserve: async () => true,
    };
    const runs: RunEvents = {
      changed: async (id, from, run) => void runChanges.push([id, from, run]),
    };
    return createBasicSendStep({
      store,
      limiter: unlimitedLimiter,
      recipients,
      runs,
      options: resolveRunnerOptions({} as CampaignRunnerOptions),
      report: async () => {},
    });
  }

  function input(
    key: string,
    check: RunCheck = { proceed: true, run: campaign.run },
  ): SendStepInput {
    const job: SendJobData = {
      campaignId: 'c1',
      runAttempt: 1,
      recipientKey: key,
      to: `1555000000${key.slice(1)}`,
    };
    return {
      job,
      campaign,
      client,
      attempt: { attemptsMade: 0, attempts: 5 },
      signal: new AbortController().signal,
      checkRun: async () => check,
      claim: () => store.claimRecipient('c1', 1, key),
    };
  }

  it('claims, sends with callback data, and records sent', async () => {
    expect(await step().send(input('r1'))).toEqual({ kind: 'done' });
    expect(graph.accepted).toHaveLength(1);
    expect(payloadOf(graph.accepted[0] ?? { payload: {} })).toMatchObject({
      to: '15550000001',
      biz_opaque_callback_data: 'mc1|c1|1|r1',
    });
    const record = (await store.listRecipients('c1')).recipients.find((r) => r.key === 'r1');
    expect(record).toMatchObject({ state: 'sent', messageId: graph.accepted[0]?.id });
    expect(changes).toMatchObject([
      { previous: 'sending', record: { state: 'sent' }, source: 'send' },
    ]);
  });

  it('records unknown on any send error, after one request', async () => {
    graph.failNext(
      { kind: 'meta-error', status: 400, code: 131026 },
      { when: sentTo('15550000001') },
    );
    await step().send(input('r1'));
    expect(graph.requests.filter(sentTo('15550000001'))).toHaveLength(1);
    expect(changes[0]).toMatchObject({ record: { state: 'unknown', reason: 'delivery_unknown' } });
    expect(changes[0]?.error).toBeInstanceOf(Error);
  });

  it('records unknown without a request when it finds the recipient already sending', async () => {
    await store.claimRecipient('c1', 1, 'r1');
    await step().send(input('r1'));
    expect(graph.requests).toHaveLength(0);
    expect(changes[0]).toMatchObject({
      previous: 'sending',
      record: { state: 'unknown', reason: 'found_sending' },
    });
  });

  it('does nothing for a recipient that is done or missing', async () => {
    await step().send(input('r1'));
    await step().send(input('r1'));
    await step().send(input('r9'));
    expect(graph.requests).toHaveLength(1);
  });

  it('stops when the run check says so, before claiming', async () => {
    const result = { kind: 'defer', untilMs: 123 } as const;
    expect(await step().send(input('r1', { proceed: false, result }))).toBe(result);
    expect(graph.requests).toHaveLength(0);
    expect((await store.claimRecipient('c1', 1, 'r1')).outcome).toBe('claimed');
  });

  it('reports the run it completes', async () => {
    await store.finishPass('c1', 1, 1);
    await step().send(input('r1'));
    expect(runChanges).toHaveLength(0);
    await step().send(input('r2'));
    expect(runChanges).toMatchObject([['c1', 'running', { status: 'completed' }]]);
  });
});

describe('the unlimited limiter', () => {
  it('grants every take at once', async () => {
    expect(await unlimitedLimiter.take({ phoneNumberId: '1', tenantId: 't' })).toEqual({
      granted: true,
      waitMs: 0,
      degraded: false,
    });
    await expect(unlimitedLimiter.block('1', 1000)).resolves.toBeUndefined();
  });
});

describe('the minimal recipient events', () => {
  const record = {
    campaignId: 'c1',
    runAttempt: 1,
    key: 'r1',
    state: 'sent' as const,
    pass: 1,
    messageId: 'wamid.1',
    messageStatus: 'held_for_quality_assessment',
    updatedAt: 1,
  };

  it('tells onRecipientOutcome about a change', async () => {
    const onRecipientOutcome = vi.fn();
    const events = createBasicRecipientEvents({
      options: { hooks: { onRecipientOutcome }, hookTimeoutMs: 100 },
    });
    await events.changed({
      campaign: { id: 'c1', phoneNumberId: '1', tenantId: 'acme' },
      previous: 'sending',
      record,
      source: 'send',
    });
    expect(onRecipientOutcome).toHaveBeenCalledWith({
      campaignId: 'c1',
      tenantId: 'acme',
      runAttempt: 1,
      recipientKey: 'r1',
      previous: 'sending',
      state: 'sent',
      source: 'send',
      messageId: 'wamid.1',
      messageStatus: 'held_for_quality_assessment',
    });
  });

  it('refuses a start only when reserve returns false', async () => {
    const input = { campaignId: 'c1', phoneNumberId: '1', runAttempt: 1, count: 2 };
    const answer = (
      reserve: NonNullable<
        Parameters<typeof createBasicRecipientEvents>[0]['options']['hooks']['reserve']
      >,
    ) =>
      createBasicRecipientEvents({ options: { hooks: { reserve }, hookTimeoutMs: 20 } }).reserve(
        input,
      );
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
    expect(
      await createBasicRecipientEvents({ options: { hooks: {}, hookTimeoutMs: 20 } }).reserve(
        input,
      ),
    ).toBe(true);
  });
});
