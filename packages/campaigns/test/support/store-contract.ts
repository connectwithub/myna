/**
 * The behaviour every CampaignStore must have. Run it against a store with
 * `describeStoreContract(name, factory)`; the factory builds a fresh, empty
 * store for each test.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CampaignConflictError } from '../../src/errors.js';
import { encodeCallbackData } from '../../src/ids.js';
import { pendingOf } from '../../src/status.js';
import type { CampaignStore, RecipientUpdate, RunTransition } from '../../src/store/store.js';
import type {
  Campaign,
  CampaignCounters,
  RecipientRecord,
  RecipientState,
  RunState,
  StatusUpdate,
} from '../../src/types.js';

/** Retention and parking times the suite gives the store, short enough to wait out. */
export interface StoreContractOptions {
  /** How long completed and cancelled campaigns live, in ms. */
  readonly retentionMs: number;
  /** How long parked statuses live, in ms. */
  readonly parkedStatusTtlMs: number;
}

/** A store under test, with a way to let time pass for it. */
export interface StoreUnderTest {
  /** The store. */
  readonly store: CampaignStore;
  /** Let `ms` pass for the store: move its clock, or wait. */
  elapse(ms: number): Promise<void>;
  /** Release the store's resources. */
  close?(): Promise<void>;
}

/** Builds a fresh, empty store. */
export type StoreFactory = (options: StoreContractOptions) => Promise<StoreUnderTest>;

/** The times the suite uses. */
export const CONTRACT_OPTIONS: StoreContractOptions = { retentionMs: 1000, parkedStatusTtlMs: 400 };

const PHONE = '100000000000001';

/** A campaign input as the runner would store it. */
export function storedInput(id: string, startAt?: number): Omit<Campaign, 'run' | 'counters'> {
  return {
    id,
    phoneNumberId: PHONE,
    template: { name: 'offer', language: 'en_US', body: ['Myna'] },
    audience: { list: id },
    ...(startAt === undefined ? {} : { startAt }),
  };
}

/** Check the counter invariants. */
export function expectInvariants(counters: CampaignCounters | undefined): void {
  expect(counters).toBeDefined();
  const c = counters as CampaignCounters;
  expect(c.sent + c.failed + c.unknown + c.skipped).toBeLessThanOrEqual(c.queued);
  expect(c.read).toBeLessThanOrEqual(c.delivered);
  expect(c.delivered).toBeLessThanOrEqual(c.sent);
  for (const value of Object.values(c)) expect(value).toBeGreaterThanOrEqual(0);
}

/** Run the contract suite against the stores a factory builds. */
export function describeStoreContract(name: string, factory: StoreFactory): void {
  describe(`${name} store contract`, () => {
    let subject: StoreUnderTest;
    let store: CampaignStore;

    beforeEach(async () => {
      subject = await factory(CONTRACT_OPTIONS);
      store = subject.store;
    });
    afterEach(async () => {
      await subject.close?.();
    });

    /** Create and start a campaign. */
    async function started(id: string): Promise<RunState> {
      await store.createCampaign(storedInput(id));
      const run = await store.transitionRun(id, { kind: 'start' });
      if (!run) throw new Error(`could not start ${id}`);
      return run;
    }

    /** Create, start and enqueue keys in pass 1. */
    async function seeded(id: string, keys: ReadonlyArray<string>): Promise<void> {
      await started(id);
      await store.enqueueRecipients(id, 1, 1, keys);
    }

    async function recordOf(id: string, key: string): Promise<RecipientRecord | undefined> {
      const page = await store.listRecipients(id, { limit: 1000 });
      return page.recipients.find((r) => r.key === key);
    }

    async function update(
      id: string,
      key: string,
      change: Omit<RecipientUpdate, 'campaignId' | 'runAttempt' | 'key'>,
    ) {
      return store.updateRecipient({ campaignId: id, runAttempt: 1, key, ...change });
    }

    function status(
      id: string,
      key: string,
      value: string,
      extra: Partial<StatusUpdate> = {},
    ): StatusUpdate {
      return {
        messageId: `wamid.${id}.${key}`,
        status: value,
        timestamp: '1790000000',
        callbackData: encodeCallbackData({ campaignId: id, runAttempt: 1, recipientKey: key }),
        ...extra,
      };
    }

    /** Put a recipient of campaign `id` (started, pass 1) into `state` through the store's own methods. */
    async function putInState(id: string, key: string, state: RecipientState): Promise<void> {
      if (state === 'skipped') {
        await update(id, key, { state: 'skipped', reason: 'invalid_recipient' });
        return;
      }
      await store.enqueueRecipients(id, 1, 1, [key]);
      if (state === 'queued') return;
      await store.claimRecipient(id, 1, key);
      if (state === 'sending') return;
      if (state === 'retrying' || state === 'failed' || state === 'unknown') {
        await update(id, key, { state, ...(state === 'failed' ? { reason: 'rejected' } : {}) });
        return;
      }
      await update(id, key, { state: 'sent', messageId: `wamid.${id}.${key}` });
      if (state === 'sent') return;
      await store.applyStatus(status(id, key, state));
    }

    const ALL_STATES: ReadonlyArray<RecipientState> = [
      'queued',
      'sending',
      'retrying',
      'sent',
      'delivered',
      'read',
      'deleted',
      'failed',
      'unknown',
      'skipped',
    ];

    describe('campaigns', () => {
      it('stores a new campaign as scheduled, with zero counters', async () => {
        const created = await store.createCampaign(storedInput('c1', 1_900_000_000_000));
        expect(created).toMatchObject({
          id: 'c1',
          phoneNumberId: PHONE,
          template: { name: 'offer', language: 'en_US', body: ['Myna'] },
          audience: { list: 'c1' },
          startAt: 1_900_000_000_000,
          run: {
            status: 'scheduled',
            runAttempt: 0,
            pass: 0,
            limitPauses: 0,
            failureStreak: 0,
            startAt: 1_900_000_000_000,
          },
          counters: {
            queued: 0,
            sent: 0,
            delivered: 0,
            read: 0,
            failed: 0,
            unknown: 0,
            skipped: 0,
          },
        });
        expect(created.run.createdAt).toEqual(expect.any(Number));
        expect(await store.getCampaign('c1')).toEqual(created);
      });

      it('answers undefined for a campaign it does not hold', async () => {
        expect(await store.getCampaign('nope')).toBeUndefined();
        expect(await store.getCounters('nope')).toBeUndefined();
      });

      it('refuses to create an id twice', async () => {
        await store.createCampaign(storedInput('c1'));
        const error = await store.createCampaign(storedInput('c1')).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(CampaignConflictError);
        expect(error).toMatchObject({ campaignId: 'c1', status: 'scheduled', operation: 'create' });
      });

      it('hands out copies, so changing one does not change the store', async () => {
        const created = await store.createCampaign(storedInput('c1'));
        (created.template as { name: string }).name = 'changed';
        expect((await store.getCampaign('c1'))?.template.name).toBe('offer');
      });
    });

    describe('runs', () => {
      it('lets exactly one of 20 concurrent start claims win, with run attempt 1', async () => {
        await store.createCampaign(storedInput('c1'));
        const results = await Promise.all(
          Array.from({ length: 20 }, () => store.transitionRun('c1', { kind: 'start' })),
        );
        const winners = results.filter((r): r is RunState => r !== null);
        expect(winners).toHaveLength(1);
        expect(winners[0]).toMatchObject({ status: 'running', runAttempt: 1, pass: 1 });
        expect(winners[0]?.startedAt).toEqual(expect.any(Number));
      });

      it('increments the pass on resume and keeps the run attempt', async () => {
        await started('c1');
        await store.transitionRun('c1', { kind: 'pause' });
        expect(await store.transitionRun('c1', { kind: 'resume' })).toMatchObject({
          status: 'running',
          runAttempt: 1,
          pass: 2,
        });
        await store.transitionRun('c1', { kind: 'halt', reason: { kind: 'repeated_failures' } });
        const resumed = await store.transitionRun('c1', { kind: 'resume' });
        expect(resumed).toMatchObject({ status: 'running', runAttempt: 1, pass: 3 });
        expect(resumed?.haltReason).toBeUndefined();
      });

      type Shape =
        | 'scheduled'
        | 'running'
        | 'paused-manual'
        | 'paused-limit'
        | 'halted'
        | 'completed'
        | 'cancelled';
      const SHAPES: ReadonlyArray<Shape> = [
        'scheduled',
        'running',
        'paused-manual',
        'paused-limit',
        'halted',
        'completed',
        'cancelled',
      ];
      const RESUME_AT = 1_800_000_000_000;

      async function inShape(id: string, shape: Shape): Promise<void> {
        await store.createCampaign(storedInput(id));
        if (shape === 'scheduled') return;
        if (shape === 'cancelled') {
          await store.transitionRun(id, { kind: 'cancel' });
          return;
        }
        await store.transitionRun(id, { kind: 'start' });
        if (shape === 'paused-manual') await store.transitionRun(id, { kind: 'pause' });
        if (shape === 'paused-limit') {
          await store.transitionRun(id, { kind: 'pause-for-limit', resumeAt: RESUME_AT });
        }
        if (shape === 'halted') {
          await store.transitionRun(id, { kind: 'halt', reason: { kind: 'rate_limited' } });
        }
        if (shape === 'completed') await store.finishPass(id, 1, 1);
      }

      const transitions: ReadonlyArray<[RunTransition, ReadonlyArray<Shape>]> = [
        [{ kind: 'start' }, ['scheduled']],
        [{ kind: 'pause' }, ['running', 'paused-limit']],
        [{ kind: 'pause-for-limit', resumeAt: RESUME_AT + 5 }, ['running']],
        [{ kind: 'end-limit-pause', resumeAt: RESUME_AT }, ['paused-limit']],
        [{ kind: 'resume' }, ['paused-manual', 'paused-limit', 'halted']],
        [{ kind: 'halt', reason: { kind: 'repeated_failures' } }, ['running', 'paused-limit']],
        [{ kind: 'cancel' }, ['scheduled', 'running', 'paused-manual', 'paused-limit', 'halted']],
        [
          { kind: 'set-total', runAttempt: 1, pass: 1, total: 7 },
          ['running', 'paused-manual', 'paused-limit', 'halted'],
        ],
      ];

      it('applies each run transition only from the statuses its table allows', async () => {
        const outcomes: string[] = [];
        let n = 0;
        for (const [transition, allowed] of transitions) {
          for (const shape of SHAPES) {
            n += 1;
            const id = `t${n}`;
            await inShape(id, shape);
            const before = (await store.getCampaign(id))?.run;
            const after = await store.transitionRun(id, transition);
            const applied = after !== null;
            outcomes.push(`${transition.kind} from ${shape}: ${applied ? 'applied' : 'refused'}`);
            expect(applied, `${transition.kind} from ${shape}`).toBe(allowed.includes(shape));
            if (!applied) expect((await store.getCampaign(id))?.run).toEqual(before);
          }
        }
        expect(outcomes).toHaveLength(transitions.length * SHAPES.length);
      });

      it('sets the fields of each status and clears those of the one it leaves', async () => {
        await started('c1');
        expect(
          await store.transitionRun('c1', { kind: 'pause-for-limit', resumeAt: 5 }),
        ).toMatchObject({
          status: 'paused',
          pauseReason: 'rate_limit',
          resumeAt: 5,
        });
        const halted = await store.transitionRun('c1', {
          kind: 'halt',
          reason: { kind: 'error', code: 132015, category: 'template', message: 'paused' },
        });
        expect(halted).toMatchObject({
          status: 'halted',
          haltReason: { kind: 'error', code: 132015 },
          haltedAt: expect.any(Number),
        });
        expect(halted?.pauseReason).toBeUndefined();
        expect(halted?.resumeAt).toBeUndefined();
        const cancelled = await store.transitionRun('c1', { kind: 'cancel' });
        expect(cancelled).toMatchObject({ status: 'cancelled', cancelledAt: expect.any(Number) });
        expect(cancelled?.haltReason).toBeUndefined();
      });

      it('counts rate-limit pauses in a row, and clears the count on resume', async () => {
        expect((await started('c1')).limitPauses).toBe(0);
        expect(
          await store.transitionRun('c1', { kind: 'pause-for-limit', resumeAt: 10 }),
        ).toMatchObject({
          limitPauses: 1,
        });
        expect(
          await store.transitionRun('c1', { kind: 'end-limit-pause', resumeAt: 10 }),
        ).toMatchObject({
          status: 'running',
          limitPauses: 1,
        });
        await store.transitionRun('c1', { kind: 'pause-for-limit', resumeAt: 20 });
        expect((await store.getCampaign('c1'))?.run.limitPauses).toBe(2);
        await store.transitionRun('c1', { kind: 'halt', reason: { kind: 'rate_limited' } });
        expect(await store.transitionRun('c1', { kind: 'resume' })).toMatchObject({
          status: 'running',
          limitPauses: 0,
        });
      });

      it('turns a rate-limit pause into a manual one that no longer ends by itself', async () => {
        await started('c1');
        await store.transitionRun('c1', { kind: 'pause-for-limit', resumeAt: 1000 });
        const manual = await store.transitionRun('c1', { kind: 'pause' });
        expect(manual).toMatchObject({ status: 'paused', pauseReason: 'manual', limitPauses: 1 });
        expect(manual?.resumeAt).toBeUndefined();
        expect(
          await store.transitionRun('c1', { kind: 'end-limit-pause', resumeAt: 1000 }),
        ).toBeNull();
        expect(await store.transitionRun('c1', { kind: 'resume' })).toMatchObject({
          status: 'running',
        });
      });

      it('ends a rate-limit pause only for the resume time the caller read', async () => {
        await started('c1');
        await store.transitionRun('c1', { kind: 'pause-for-limit', resumeAt: 1000 });
        expect(
          await store.transitionRun('c1', { kind: 'end-limit-pause', resumeAt: 999 }),
        ).toBeNull();
        expect(
          await store.transitionRun('c1', { kind: 'end-limit-pause', resumeAt: 1000 }),
        ).toMatchObject({
          status: 'running',
        });
        expect(
          await store.transitionRun('c1', { kind: 'end-limit-pause', resumeAt: 1000 }),
        ).toBeNull();
      });

      it('refuses a transition fenced to another run attempt', async () => {
        await started('c1');
        expect(
          await store.transitionRun('c1', {
            kind: 'halt',
            reason: { kind: 'rate_limited' },
            runAttempt: 2,
          }),
        ).toBeNull();
        expect(
          await store.transitionRun('c1', { kind: 'set-total', runAttempt: 1, pass: 2, total: 1 }),
        ).toBeNull();
        expect(
          await store.transitionRun('c1', { kind: 'set-total', runAttempt: 1, pass: 1, total: 9 }),
        ).toMatchObject({
          status: 'running',
          total: 9,
        });
      });

      it('answers null for a campaign it does not hold', async () => {
        expect(await store.transitionRun('nope', { kind: 'start' })).toBeNull();
      });

      it('lists due scheduled campaigns, earliest first', async () => {
        await store.createCampaign(storedInput('later', 2000));
        await store.createCampaign(storedInput('first', 500));
        await store.createCampaign(storedInput('second', 800));
        await store.createCampaign(storedInput('gone', 100));
        await store.transitionRun('gone', { kind: 'start' });
        expect(await store.dueScheduled(1000)).toEqual(['first', 'second']);
        expect(await store.dueScheduled(1000, 1)).toEqual(['first']);
        expect(await store.dueScheduled(400)).toEqual([]);
      });

      it('counts a scheduled campaign without a start time as due', async () => {
        const created = await store.createCampaign(storedInput('now'));
        expect(await store.dueScheduled(created.run.createdAt)).toEqual(['now']);
      });

      it('lists running, paused and halted campaigns as active', async () => {
        await store.createCampaign(storedInput('due-later'));
        await started('is-running');
        await started('is-paused');
        await store.transitionRun('is-paused', { kind: 'pause' });
        await started('is-halted');
        await store.transitionRun('is-halted', { kind: 'halt', reason: { kind: 'rate_limited' } });
        await started('is-done');
        await store.finishPass('is-done', 1, 1);
        await started('is-cancelled');
        await store.transitionRun('is-cancelled', { kind: 'cancel' });
        expect([...(await store.activeCampaigns())].sort()).toEqual([
          'is-halted',
          'is-paused',
          'is-running',
        ]);
      });
    });

    describe('enqueueing', () => {
      it('creates queued records once per key and reports the new ones', async () => {
        await started('c1');
        expect(await store.enqueueRecipients('c1', 1, 1, ['a', 'b', 'a'])).toEqual({
          keys: ['a', 'b'],
          created: 2,
        });
        expect(await store.enqueueRecipients('c1', 1, 1, ['a', 'c'])).toEqual({
          keys: ['a', 'c'],
          created: 1,
        });
        expect(await store.getCounters('c1')).toMatchObject({ queued: 3 });
        expect(await recordOf('c1', 'a')).toMatchObject({
          state: 'queued',
          pass: 1,
          runAttempt: 1,
        });
      });

      it('writes nothing for a stale attempt or pass, or a run that is not running or paused', async () => {
        await started('c1');
        expect(await store.enqueueRecipients('c1', 2, 1, ['a'])).toBeNull();
        expect(await store.enqueueRecipients('c1', 1, 2, ['a'])).toBeNull();
        await store.transitionRun('c1', { kind: 'halt', reason: { kind: 'rate_limited' } });
        expect(await store.enqueueRecipients('c1', 1, 1, ['a'])).toBeNull();
        await store.createCampaign(storedInput('c2'));
        expect(await store.enqueueRecipients('c2', 0, 0, ['a'])).toBeNull();
        expect(await store.getCounters('c1')).toMatchObject({ queued: 0 });
      });

      it('returns only keys with no record or a queued or retrying one, and stamps their pass', async () => {
        await started('c1');
        for (const state of ALL_STATES) await putInState('c1', state, state);
        await store.transitionRun('c1', { kind: 'pause' });
        await store.transitionRun('c1', { kind: 'resume' });

        const result = await store.enqueueRecipients('c1', 1, 2, [...ALL_STATES, 'new']);

        expect([...(result?.keys ?? [])].sort()).toEqual(['new', 'queued', 'retrying']);
        expect(result?.created).toBe(1);
        expect(await recordOf('c1', 'queued')).toMatchObject({ pass: 2 });
        expect(await recordOf('c1', 'retrying')).toMatchObject({ pass: 2 });
        expect(await recordOf('c1', 'sending')).toMatchObject({ state: 'sending', pass: 1 });
      });

      it('skips the queued and retrying keys a pass did not see when the pass ends', async () => {
        await started('c1');
        for (const state of ALL_STATES) await putInState('c1', state, state);
        await putInState('c1', 'queued-seen', 'queued');
        await store.transitionRun('c1', { kind: 'pause' });
        await store.transitionRun('c1', { kind: 'resume' });
        await store.enqueueRecipients('c1', 1, 2, ['queued-seen']);

        const ended = await store.finishPass('c1', 1, 2);

        expect(ended?.skipped).toEqual([
          { previous: 'queued', record: await recordOf('c1', 'queued') },
          { previous: 'retrying', record: await recordOf('c1', 'retrying') },
        ]);
        expect(ended?.skipped.map(({ record }) => record)).toMatchObject([
          { key: 'queued', state: 'skipped', reason: 'not_in_audience', pass: 1 },
          { key: 'retrying', state: 'skipped', reason: 'not_in_audience', pass: 1 },
        ]);
        expect(await recordOf('c1', 'queued')).toMatchObject({
          state: 'skipped',
          reason: 'not_in_audience',
        });
        expect(await recordOf('c1', 'queued-seen')).toMatchObject({ state: 'queued' });
        expect(await recordOf('c1', 'sending')).toMatchObject({ state: 'sending' });
        expectInvariants(await store.getCounters('c1'));
      });

      it('lists every record a pass skipped, in key order, with the state it had before', async () => {
        await started('c1');
        const keys = ['k3', 'k1', 'k2', 'k0'];
        await store.enqueueRecipients('c1', 1, 1, keys);
        await store.claimRecipient('c1', 1, 'k2');
        await update('c1', 'k2', { state: 'retrying' });
        await store.transitionRun('c1', { kind: 'pause' });
        await store.transitionRun('c1', { kind: 'resume' });
        await store.enqueueRecipients('c1', 1, 2, ['k0']);
        const before = await store.getCounters('c1');

        const ended = await store.finishPass('c1', 1, 2);

        expect(ended?.skipped.map(({ previous, record }) => [record.key, previous])).toEqual([
          ['k1', 'queued'],
          ['k2', 'retrying'],
          ['k3', 'queued'],
        ]);
        expect(await store.getCounters('c1')).toEqual({
          ...before,
          skipped: (before?.skipped ?? 0) + 3,
        });
        expect(await store.finishPass('c1', 1, 2)).toEqual({ skipped: [] });
      });

      it('refuses to end any pass but the current one', async () => {
        await started('c1');
        expect(await store.finishPass('c1', 1, 2)).toBeNull();
        expect(await store.finishPass('c1', 2, 1)).toBeNull();
      });

      it('completes a run whose pass ends with nothing pending, and only once', async () => {
        await started('c1');
        const ended = await store.finishPass('c1', 1, 1);
        expect(ended?.completed).toMatchObject({
          status: 'completed',
          completedAt: expect.any(Number),
        });
        expect(await store.transitionRun('c1', { kind: 'complete' })).toBeNull();
        expect(await store.finishPass('c1', 1, 1)).toBeNull();
      });

      it('completes the run with the write that settles the last pending recipient', async () => {
        await seeded('c1', ['a', 'b']);
        expect(await store.finishPass('c1', 1, 1)).toEqual({ skipped: [] });
        await store.claimRecipient('c1', 1, 'a');
        const first = await update('c1', 'a', { state: 'sent', messageId: 'wamid.a' });
        expect(first?.completed).toBeUndefined();
        expect(await store.transitionRun('c1', { kind: 'complete' })).toBeNull();
        await store.claimRecipient('c1', 1, 'b');
        const last = await update('c1', 'b', { state: 'failed', reason: 'rejected' });
        expect(last?.completed).toMatchObject({ status: 'completed' });
        expect((await store.getCampaign('c1'))?.run.status).toBe('completed');
      });

      it('completes a running run on request once its pass is finished and settled', async () => {
        await seeded('c1', ['a']);
        await store.finishPass('c1', 1, 1);
        await store.transitionRun('c1', { kind: 'pause-for-limit', resumeAt: 1 });
        await store.claimRecipient('c1', 1, 'a');
        const settled = await update('c1', 'a', { state: 'sent', messageId: 'wamid.a' });
        expect(settled?.completed).toBeUndefined();
        await store.transitionRun('c1', { kind: 'end-limit-pause', resumeAt: 1 });
        expect(await store.transitionRun('c1', { kind: 'complete' })).toMatchObject({
          status: 'completed',
        });
      });
    });

    describe('claims', () => {
      it('claims a queued recipient once; a second claim finds it in flight', async () => {
        await seeded('c1', ['a']);
        const first = await store.claimRecipient('c1', 1, 'a');
        expect(first).toMatchObject({ outcome: 'claimed', record: { state: 'sending' } });
        expect(first.outcome === 'claimed' && first.record.claimedAt).toEqual(expect.any(Number));
        expect(await store.claimRecipient('c1', 1, 'a')).toMatchObject({ outcome: 'in-flight' });
      });

      it('lets exactly one of 20 concurrent claims of a recipient win', async () => {
        await seeded('c1', ['a']);
        const results = await Promise.all(
          Array.from({ length: 20 }, () => store.claimRecipient('c1', 1, 'a')),
        );
        expect(results.filter((r) => r.outcome === 'claimed')).toHaveLength(1);
      });

      it('claims a retrying recipient again, and finds a final one done', async () => {
        await started('c1');
        await putInState('c1', 'r', 'retrying');
        expect(await store.claimRecipient('c1', 1, 'r')).toMatchObject({ outcome: 'claimed' });
        for (const state of [
          'sent',
          'delivered',
          'read',
          'deleted',
          'failed',
          'unknown',
          'skipped',
        ] as const) {
          await putInState('c1', state, state);
          expect(await store.claimRecipient('c1', 1, state), state).toMatchObject({
            outcome: 'done',
            record: { state },
          });
        }
      });

      it('finds no record for an unknown key, campaign or run attempt', async () => {
        await seeded('c1', ['a']);
        expect(await store.claimRecipient('c1', 1, 'b')).toEqual({ outcome: 'missing' });
        expect(await store.claimRecipient('c1', 2, 'a')).toEqual({ outcome: 'missing' });
        expect(await store.claimRecipient('c9', 1, 'a')).toEqual({ outcome: 'missing' });
      });

      it('lists recipients claimed before a cut-off as stale', async () => {
        await seeded('c1', ['a', 'b']);
        await store.claimRecipient('c1', 1, 'a');
        const cutOff = Number.MAX_SAFE_INTEGER;
        expect((await store.staleClaims('c1', cutOff)).map((r) => r.key)).toEqual(['a']);
        expect(await store.staleClaims('c1', 0)).toEqual([]);
        expect(await store.staleClaims('nope', cutOff)).toEqual([]);
      });
    });

    describe('recipient changes', () => {
      const TARGETS: ReadonlyArray<RecipientUpdate['state']> = [
        'sent',
        'retrying',
        'failed',
        'unknown',
        'skipped',
      ];
      const allowedFrom: Record<RecipientUpdate['state'], ReadonlyArray<RecipientState | null>> = {
        sent: [...ALL_STATES],
        retrying: ['sending'],
        failed: ['sending'],
        unknown: ['sending'],
        skipped: [null, 'queued', 'retrying'],
      };

      it('applies a send-side change only from the states its table allows', async () => {
        let n = 0;
        for (const target of TARGETS) {
          for (const from of [null, ...ALL_STATES] as const) {
            n += 1;
            const id = `u${n}`;
            await started(id);
            if (from !== null) await putInState(id, 'k', from);
            const before = await store.getCounters(id);
            const change = await update(id, 'k', {
              state: target,
              ...(target === 'sent' ? { messageId: `wamid.${id}.k` } : {}),
            });
            const allowed = allowedFrom[target].includes(from);
            expect(change !== null, `${target} from ${String(from)}`).toBe(allowed);
            if (!allowed) {
              expect(await store.getCounters(id)).toEqual(before);
              expect((await recordOf(id, 'k'))?.state).toBe(from ?? undefined);
            }
            expectInvariants(await store.getCounters(id));
          }
        }
      });

      it('keeps the run failure streak: a counted failure adds one, sent resets it, other changes keep it', async () => {
        await seeded('c1', ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']);
        const fail = async (key: string, countsTowardBreaker = true) => {
          await store.claimRecipient('c1', 1, key);
          return update('c1', key, {
            state: 'failed',
            reason: 'rejected',
            error: { code: countsTowardBreaker ? 132012 : 131026 },
            countsTowardBreaker,
          });
        };
        expect((await fail('a'))?.failureStreak).toBe(1);
        expect((await fail('b'))?.failureStreak).toBe(2);
        expect((await store.getCampaign('c1'))?.run.failureStreak).toBe(2);
        const recipientFailure = await fail('h', false);
        expect(recipientFailure).toMatchObject({ record: { state: 'failed' }, failureStreak: 2 });
        expect((await store.getCampaign('c1'))?.run.failureStreak).toBe(2);

        await store.claimRecipient('c1', 1, 'c');
        const retrying = await update('c1', 'c', { state: 'retrying', countsTowardBreaker: true });
        expect(retrying?.failureStreak).toBe(2);
        await store.claimRecipient('c1', 1, 'c');
        const unknown = await update('c1', 'c', { state: 'unknown', reason: 'delivery_unknown' });
        expect(unknown?.failureStreak).toBe(2);
        const skipped = await update('c1', 'd', { state: 'skipped', reason: 'cancelled' });
        expect(skipped?.failureStreak).toBe(2);
        expect(await update('c1', 'e', { state: 'failed', countsTowardBreaker: true })).toBeNull();
        expect((await store.transitionRun('c1', { kind: 'pause' }))?.failureStreak).toBe(2);
        await store.transitionRun('c1', { kind: 'resume' });

        await store.claimRecipient('c1', 1, 'e');
        await store.applyStatus(status('c1', 'e', 'delivered'));
        const late = await update('c1', 'e', { state: 'sent', messageId: 'wamid.c1.e' });
        expect(late?.failureStreak).toBe(0);
        expect((await fail('f'))?.failureStreak).toBe(1);
        await store.claimRecipient('c1', 1, 'g');
        const sent = await update('c1', 'g', { state: 'sent', messageId: 'wamid.c1.g' });
        expect(sent?.failureStreak).toBe(0);
        expect((await store.getCampaign('c1'))?.run.failureStreak).toBe(0);
      });

      it('clears the run rate-limit pause count on a send recorded sent, and on nothing else', async () => {
        await seeded('c1', ['a', 'b', 'c', 'd', 'e']);
        const pauseAndEnd = async (resumeAt: number) => {
          await store.transitionRun('c1', { kind: 'pause-for-limit', resumeAt });
          return store.transitionRun('c1', { kind: 'end-limit-pause', resumeAt });
        };
        await pauseAndEnd(10);
        expect((await pauseAndEnd(20))?.limitPauses).toBe(2);

        await store.claimRecipient('c1', 1, 'a');
        await update('c1', 'a', { state: 'retrying' });
        await store.claimRecipient('c1', 1, 'b');
        await update('c1', 'b', { state: 'failed', reason: 'rejected', countsTowardBreaker: true });
        await store.claimRecipient('c1', 1, 'c');
        await update('c1', 'c', { state: 'unknown', reason: 'delivery_unknown' });
        await update('c1', 'd', { state: 'skipped', reason: 'cancelled' });
        await store.applyStatus(status('c1', 'c', 'sent'));
        expect((await store.getCampaign('c1'))?.run.limitPauses).toBe(2);

        await store.claimRecipient('c1', 1, 'e');
        await update('c1', 'e', { state: 'sent', messageId: 'wamid.c1.e' });
        expect((await store.getCampaign('c1'))?.run.limitPauses).toBe(0);
        expect(
          await store.transitionRun('c1', { kind: 'pause-for-limit', resumeAt: 30 }),
        ).toMatchObject({ status: 'paused', limitPauses: 1 });
      });

      it('moves a claimed recipient to sent with its message id and counts it', async () => {
        await seeded('c1', ['a']);
        await store.claimRecipient('c1', 1, 'a');
        const change = await update('c1', 'a', {
          state: 'sent',
          messageId: 'wamid.a',
          messageStatus: 'held_for_quality_assessment',
        });
        expect(change).toMatchObject({
          previous: 'sending',
          record: {
            state: 'sent',
            messageId: 'wamid.a',
            messageStatus: 'held_for_quality_assessment',
          },
        });
        expect(await store.getCounters('c1')).toMatchObject({ queued: 1, sent: 1 });
      });

      it('records the reason and the error of a failure', async () => {
        await seeded('c1', ['a', 'b']);
        await store.claimRecipient('c1', 1, 'a');
        await update('c1', 'a', {
          state: 'retrying',
          error: { code: 131000, category: 'transient', message: 'try later' },
        });
        expect(await recordOf('c1', 'a')).toMatchObject({
          state: 'retrying',
          error: { code: 131000 },
        });
        await store.claimRecipient('c1', 1, 'a');
        await update('c1', 'a', { state: 'failed', reason: 'retries_exhausted' });
        expect(await recordOf('c1', 'a')).toMatchObject({
          state: 'failed',
          reason: 'retries_exhausted',
          error: { code: 131000 },
        });
        expect(await store.getCounters('c1')).toMatchObject({ queued: 2, failed: 1 });
      });

      it('creates a skipped record for a recipient that had none, counted as queued and skipped', async () => {
        await started('c1');
        const change = await update('c1', 'bad', { state: 'skipped', reason: 'invalid_recipient' });
        expect(change).toMatchObject({ previous: null, record: { state: 'skipped', pass: 1 } });
        expect(await store.getCounters('c1')).toMatchObject({ queued: 1, skipped: 1 });
      });

      it('applies a change only when the from and claimedAt guards match', async () => {
        await seeded('c1', ['a', 'b']);
        expect(await update('c1', 'a', { state: 'skipped', from: [null] })).toBeNull();
        const claim = await store.claimRecipient('c1', 1, 'a');
        const claimedAt = claim.outcome === 'claimed' ? claim.record.claimedAt : undefined;
        expect(
          await update('c1', 'a', { state: 'unknown', claimedAt: (claimedAt ?? 0) - 1 }),
        ).toBeNull();
        expect(
          await update('c1', 'a', { state: 'unknown', reason: 'stale_claim', claimedAt }),
        ).toMatchObject({ record: { state: 'unknown', reason: 'stale_claim' } });
      });

      it('settles an unknown recipient as sent when its send finally records', async () => {
        await seeded('c1', ['a']);
        await store.claimRecipient('c1', 1, 'a');
        await update('c1', 'a', { state: 'unknown', reason: 'found_sending', from: ['sending'] });
        expect(await store.getCounters('c1')).toMatchObject({ unknown: 1, sent: 0 });
        const change = await update('c1', 'a', { state: 'sent', messageId: 'wamid.a' });
        expect(change?.record).toMatchObject({ state: 'sent', messageId: 'wamid.a' });
        expect(change?.record.reason).toBeUndefined();
        expect(await store.getCounters('c1')).toMatchObject({ unknown: 0, sent: 1 });
      });

      it('writes nothing for a campaign or run attempt it does not hold', async () => {
        await seeded('c1', ['a']);
        expect(
          await store.updateRecipient({
            campaignId: 'c9',
            runAttempt: 1,
            key: 'a',
            state: 'skipped',
          }),
        ).toBeNull();
        expect(
          await store.updateRecipient({
            campaignId: 'c1',
            runAttempt: 2,
            key: 'a',
            state: 'skipped',
          }),
        ).toBeNull();
      });
    });

    describe('statuses', () => {
      it('applies a status found by its callback data', async () => {
        await seeded('c1', ['a']);
        await store.claimRecipient('c1', 1, 'a');
        await update('c1', 'a', { state: 'sent', messageId: 'wamid.c1.a' });
        const result = await store.applyStatus(
          status('c1', 'a', 'delivered', { pricing: { type: 'regular' } }),
        );
        expect(result).toMatchObject({
          outcome: 'applied',
          campaignId: 'c1',
          recipientKey: 'a',
          state: 'delivered',
          previous: 'sent',
          record: { pricing: { type: 'regular' } },
        });
        expect(await store.getCounters('c1')).toMatchObject({ sent: 1, delivered: 1, read: 0 });
      });

      it('applies a status that arrives before the send records sent, and never moves it back', async () => {
        await seeded('c1', ['a']);
        await store.claimRecipient('c1', 1, 'a');
        expect(await store.applyStatus(status('c1', 'a', 'delivered'))).toMatchObject({
          outcome: 'applied',
          state: 'delivered',
        });
        const sent = await update('c1', 'a', { state: 'sent', messageId: 'wamid.c1.a' });
        expect(sent?.record).toMatchObject({ state: 'delivered', messageId: 'wamid.c1.a' });
        expect(await store.getCounters('c1')).toMatchObject({ sent: 1, delivered: 1 });
      });

      it('counts a read without a delivered in both', async () => {
        await seeded('c1', ['a']);
        await store.claimRecipient('c1', 1, 'a');
        await update('c1', 'a', { state: 'sent', messageId: 'wamid.c1.a' });
        await store.applyStatus(status('c1', 'a', 'read'));
        expect(await store.getCounters('c1')).toMatchObject({ sent: 1, delivered: 1, read: 1 });
        expect(await recordOf('c1', 'a')).toMatchObject({ readAt: 1_790_000_000_000 });
        await store.applyStatus(status('c1', 'a', 'deleted'));
        expect(await store.getCounters('c1')).toMatchObject({ sent: 1, delivered: 1, read: 1 });
        expect(await recordOf('c1', 'a')).toMatchObject({ state: 'deleted' });
      });

      it('changes nothing when the same status arrives twice', async () => {
        await seeded('c1', ['a']);
        await store.claimRecipient('c1', 1, 'a');
        await update('c1', 'a', { state: 'sent', messageId: 'wamid.c1.a' });
        await store.applyStatus(status('c1', 'a', 'delivered'));
        const counters = await store.getCounters('c1');
        const record = await recordOf('c1', 'a');
        expect(await store.applyStatus(status('c1', 'a', 'delivered'))).toMatchObject({
          outcome: 'unchanged',
          state: 'delivered',
        });
        expect(await store.getCounters('c1')).toEqual(counters);
        expect(await recordOf('c1', 'a')).toEqual(record);
      });

      it('folds statuses forward only', async () => {
        await seeded('c1', ['a', 'b', 'c']);
        for (const key of ['a', 'b', 'c']) {
          await store.claimRecipient('c1', 1, key);
          await update('c1', key, { state: 'sent', messageId: `wamid.c1.${key}` });
        }
        await store.applyStatus(status('c1', 'a', 'read'));
        expect(await store.applyStatus(status('c1', 'a', 'sent'))).toMatchObject({
          outcome: 'unchanged',
          state: 'read',
        });
        await store.applyStatus(status('c1', 'b', 'delivered'));
        expect(await store.applyStatus(status('c1', 'b', 'failed'))).toMatchObject({
          outcome: 'unchanged',
          state: 'delivered',
        });
        expect(await store.applyStatus(status('c1', 'b', 'deleted'))).toMatchObject({
          outcome: 'applied',
          state: 'deleted',
        });
        expect(await store.applyStatus(status('c1', 'c', 'played'))).toMatchObject({
          outcome: 'unchanged',
          state: 'sent',
        });
        expect(await store.applyStatus(status('c1', 'c', 'something_new'))).toMatchObject({
          outcome: 'unchanged',
        });
        expect(await store.getCounters('c1')).toMatchObject({ sent: 3, delivered: 2, read: 1 });
      });

      it('fails a sent recipient on a failed status, with its error', async () => {
        await seeded('c1', ['a']);
        await store.claimRecipient('c1', 1, 'a');
        await update('c1', 'a', { state: 'sent', messageId: 'wamid.c1.a' });
        const result = await store.applyStatus(
          status('c1', 'a', 'failed', { errors: [{ code: 131049, title: 'Not delivered' }] }),
        );
        expect(result).toMatchObject({
          outcome: 'applied',
          state: 'failed',
          record: { reason: 'status_failed', error: { code: 131049, category: 'recipient' } },
        });
        expect(await store.getCounters('c1')).toMatchObject({ sent: 0, failed: 1 });
      });

      it('finds the recipient by message id when a status has no callback data', async () => {
        await seeded('c1', ['a']);
        await store.claimRecipient('c1', 1, 'a');
        await update('c1', 'a', { state: 'sent', messageId: 'wamid.x' });
        const { callbackData: _, ...rest } = status('c1', 'a', 'delivered', {
          messageId: 'wamid.x',
        });
        expect(await store.applyStatus(rest)).toMatchObject({
          outcome: 'applied',
          recipientKey: 'a',
        });
      });

      it('parks a status for an unknown message id and applies it when a send records the id', async () => {
        await seeded('c1', ['a']);
        await store.claimRecipient('c1', 1, 'a');
        expect(
          await store.applyStatus({
            messageId: 'wamid.p',
            status: 'delivered',
            timestamp: '1790000000',
          }),
        ).toEqual({ outcome: 'parked' });
        const sent = await update('c1', 'a', { state: 'sent', messageId: 'wamid.p' });
        expect(sent?.record.state).toBe('delivered');
        expect(await store.getCounters('c1')).toMatchObject({ sent: 1, delivered: 1 });
      });

      it('drops a parked status after its time to live', async () => {
        await seeded('c1', ['a']);
        await store.claimRecipient('c1', 1, 'a');
        await store.applyStatus({ messageId: 'wamid.p', status: 'read', timestamp: '1790000000' });
        await subject.elapse(CONTRACT_OPTIONS.parkedStatusTtlMs + 50);
        const sent = await update('c1', 'a', { state: 'sent', messageId: 'wamid.p' });
        expect(sent?.record.state).toBe('sent');
        expect(await store.getCounters('c1')).toMatchObject({ sent: 1, delivered: 0, read: 0 });
      });

      it('ignores foreign callback data and campaigns or attempts it does not hold, writing nothing', async () => {
        await seeded('c1', ['a']);
        await store.claimRecipient('c1', 1, 'a');
        const counters = await store.getCounters('c1');
        const records = await store.listRecipients('c1');
        const foreign = ['order-42', 'mc2|c1|1|a', 'mc1|c1|1|a|x', ''];
        for (const callbackData of foreign) {
          expect(await store.applyStatus(status('c1', 'a', 'delivered', { callbackData }))).toEqual(
            {
              outcome: 'ignored',
            },
          );
        }
        expect(
          await store.applyStatus(status('c1', 'a', 'delivered', { callbackData: 'mc1|c9|1|a' })),
        ).toEqual({ outcome: 'ignored' });
        expect(
          await store.applyStatus(status('c1', 'a', 'delivered', { callbackData: 'mc1|c1|2|a' })),
        ).toEqual({ outcome: 'ignored' });
        expect(
          await store.applyStatus(status('c1', 'zz', 'delivered', { callbackData: 'mc1|c1|1|zz' })),
        ).toEqual({ outcome: 'ignored' });
        expect(await store.getCounters('c1')).toEqual(counters);
        expect(await store.listRecipients('c1')).toEqual(records);
      });
    });

    describe('listing', () => {
      it('pages the records by key with a cursor, and filters by state', async () => {
        await seeded('c1', ['e', 'a', 'd', 'b', 'c']);
        await store.claimRecipient('c1', 1, 'b');
        const first = await store.listRecipients('c1', { limit: 2 });
        expect(first.recipients.map((r) => r.key)).toEqual(['a', 'b']);
        const second = await store.listRecipients('c1', { limit: 2, cursor: first.cursor });
        expect(second.recipients.map((r) => r.key)).toEqual(['c', 'd']);
        const third = await store.listRecipients('c1', { limit: 2, cursor: second.cursor });
        expect(third.recipients.map((r) => r.key)).toEqual(['e']);
        expect(third.cursor).toBeUndefined();
        const sending = await store.listRecipients('c1', { states: ['sending'] });
        expect(sending.recipients.map((r) => r.key)).toEqual(['b']);
        expect(await store.listRecipients('nope')).toEqual({ recipients: [] });
      });

      it('keeps no phone number in a record', async () => {
        await seeded('c1', ['a']);
        const record = await recordOf('c1', 'a');
        expect(JSON.stringify(record)).not.toMatch(/1555/);
        expect(Object.keys(record ?? {})).not.toContain('to');
      });
    });

    describe('retention and purge', () => {
      it('refuses to purge a scheduled, running or paused campaign', async () => {
        await store.createCampaign(storedInput('s'));
        await started('r');
        await started('p');
        await store.transitionRun('p', { kind: 'pause' });
        for (const id of ['s', 'r', 'p']) {
          const error = await store.purge(id).catch((e: unknown) => e);
          expect(error, id).toBeInstanceOf(CampaignConflictError);
          expect(error).toMatchObject({ campaignId: id, operation: 'purge' });
          expect(await store.getCampaign(id)).toBeDefined();
        }
      });

      it('purges one finished campaign and nothing of another', async () => {
        await seeded('c1', ['a']);
        await store.claimRecipient('c1', 1, 'a');
        await update('c1', 'a', { state: 'sent', messageId: 'wamid.c1' });
        await store.finishPass('c1', 1, 1);
        await seeded('c10', ['a']);
        await store.transitionRun('c10', { kind: 'cancel' });

        expect(await store.purge('c1')).toBe(true);

        expect(await store.getCampaign('c1')).toBeUndefined();
        expect(await store.getCampaign('c10')).toMatchObject({ run: { status: 'cancelled' } });
        expect((await store.listRecipients('c10')).recipients).toHaveLength(1);
        expect(
          await store.applyStatus({
            messageId: 'wamid.c1',
            status: 'read',
            timestamp: '1790000000',
          }),
        ).toEqual({ outcome: 'parked' });
        expect(await store.purge('c1')).toBe(false);
      });

      it('purges a halted campaign', async () => {
        await started('h');
        await store.transitionRun('h', { kind: 'halt', reason: { kind: 'rate_limited' } });
        expect(await store.purge('h')).toBe(true);
      });

      it('lets completed and cancelled campaigns expire after the retention time', async () => {
        await started('done');
        await store.finishPass('done', 1, 1);
        await store.createCampaign(storedInput('cancelled'));
        await store.transitionRun('cancelled', { kind: 'cancel' });
        await started('running');
        await subject.elapse(CONTRACT_OPTIONS.retentionMs / 2);
        expect(await store.getCampaign('done')).toBeDefined();
        await subject.elapse(CONTRACT_OPTIONS.retentionMs / 2 + 100);
        expect(await store.getCampaign('done')).toBeUndefined();
        expect(await store.getCampaign('cancelled')).toBeUndefined();
        expect(await store.getCampaign('running')).toBeDefined();
      });
    });

    it('keeps the counter invariants through a mixed run', async () => {
      await started('c1');
      for (const [i, state] of ALL_STATES.entries()) {
        await putInState('c1', `k${i}`, state);
        expectInvariants(await store.getCounters('c1'));
      }
      const counters = await store.getCounters('c1');
      expect(counters).toEqual({
        queued: 10,
        sent: 4,
        delivered: 3,
        read: 1,
        failed: 1,
        unknown: 1,
        skipped: 1,
      });
      expect(pendingOf(counters as CampaignCounters)).toBe(3);
    });
  });
}
