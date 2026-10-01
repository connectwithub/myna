import { MynaError, ValidationError } from '@mynakit/cloud-api';
import { afterEach, describe, expect, it } from 'vitest';
import { parseCallbackData } from '../src/ids.js';
import {
  type Campaign,
  CampaignConflictError,
  type CampaignErrorEvent,
  type CampaignJob,
  CampaignNotFoundError,
  type CampaignRunner,
  type JobResult,
  MemoryCampaignQueue,
  type ProgressEvent,
  type ReserveInput,
  type RunStateChangeEvent,
} from '../src/index.js';
import {
  acceptedTo,
  callbackDataFor,
  distinctCount,
  payloadOf,
  requestsTo,
  sentTo,
} from './support/fake-graph.js';
import { type Harness, recipient, recipients, startHarness } from './support/harness.js';
import { sleep, waitFor } from './support/time.js';

/** A memory queue that records every job it hands to the runner. */
class RecordingQueue extends MemoryCampaignQueue {
  readonly delivered: CampaignJob[] = [];

  override async process(
    handler: (job: CampaignJob) => Promise<JobResult>,
    options: { readonly concurrency: number },
  ): Promise<void> {
    return super.process(async (job) => {
      this.delivered.push(job);
      return handler(job);
    }, options);
  }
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

describe('CampaignRunner', () => {
  let harness: Harness;
  afterEach(() => harness.close());

  describe('a run from start to end', () => {
    it('sends to each recipient once, with callback data naming it, and completes', async () => {
      harness = await startHarness();
      harness.setAudience('c1', recipients(100));
      const queue = new RecordingQueue();
      const changes: RunStateChangeEvent[] = [];
      const runner = harness.createRunner({
        queue,
        hooks: { onRunStateChange: (event) => void changes.push(event) },
      });
      await runner.run();
      await runner.create(harness.campaign('c1'));
      const done = await waitForStatus(runner, 'c1', 'completed');

      const accepted = acceptedTo(harness.graph);
      expect(accepted).toHaveLength(100);
      expect(distinctCount(accepted)).toBe(100);
      for (let i = 0; i < 100; i += 1) {
        const { to, key } = recipient(i);
        expect(parseCallbackData(callbackDataFor(harness.graph, to))).toEqual({
          campaignId: 'c1',
          runAttempt: 1,
          recipientKey: key,
        });
      }
      expect(done.counters).toMatchObject({ queued: 100, sent: 100, failed: 0, unknown: 0 });
      expect(done.run).toMatchObject({ runAttempt: 1, pass: 1, total: 100 });

      const transitions = changes.map((c) => `${c.from}->${c.to}`);
      expect(transitions.filter((t) => t === 'running->completed')).toHaveLength(1);
      expect(transitions.filter((t) => t === 'scheduled->running')).toHaveLength(1);

      const sends = queue.delivered.filter((job) => job.name === 'send');
      expect(sends).toHaveLength(100);
      for (const job of sends) expect(job.id).toMatch(/^s\|c1\|1\|r\d{1,3}$/);
      expect(distinctCount(sends.map((job) => job.id))).toBe(100);
      expect(queue.delivered.filter((job) => job.name === 'enqueue').map((job) => job.id)).toEqual([
        'e|c1|1|1',
      ]);
    });

    it('sends the recipient’s values in place of the campaign’s, field by field', async () => {
      harness = await startHarness();
      harness.setAudience('c1', [
        { to: '15550000001', key: 'a', body: ['Ada'] },
        { to: '15550000002', key: 'b' },
      ]);
      const runner = harness.createRunner();
      await runner.run();
      await runner.create(harness.campaign('c1'));
      await waitForStatus(runner, 'c1', 'completed');
      const bodyOf = (to: string) => {
        const sent = harness.graph.accepted.find((m) => payloadOf(m).to === to);
        const payload = (sent?.payload ?? {}) as { template?: { components?: unknown } };
        return payload.template?.components;
      };
      expect(JSON.stringify(bodyOf('15550000001'))).toContain('Ada');
      expect(JSON.stringify(bodyOf('15550000002'))).toContain('Myna');
    });

    it('sends 1,000 recipients in a few seconds, each once', async () => {
      harness = await startHarness({ throughput: 1000 });
      harness.setAudience('c1', recipients(1000));
      const runner = harness.createRunner();
      await runner.run();
      const started = Date.now();
      await runner.create(harness.campaign('c1'));
      const done = await waitForStatus(runner, 'c1', 'completed', 10_000);
      expect(Date.now() - started).toBeLessThan(5000);
      expect(distinctCount(acceptedTo(harness.graph))).toBe(1000);
      expect(harness.graph.accepted).toHaveLength(1000);
      expect(done.counters).toMatchObject({ queued: 1000, sent: 1000 });
    }, 15_000);

    it('builds its client with transport retries off', async () => {
      harness = await startHarness();
      const x = recipient(3);
      harness.setAudience('c1', recipients(5));
      harness.graph.failNext({ kind: 'gateway-error', status: 502 }, { when: sentTo(x.to) });
      const runner = harness.createRunner({
        client: { ...harness.client, retry: { maxAttempts: 3 } },
      });
      await runner.run();
      await runner.create(harness.campaign('c1'));
      await waitForStatus(runner, 'c1', 'completed');
      expect(requestsTo(harness.graph, x.to)).toHaveLength(1);
    });
  });

  describe('create and start', () => {
    it('lets one of two concurrent starts win; the other gets a conflict', async () => {
      harness = await startHarness();
      harness.setAudience('c1', recipients(3));
      const runner = harness.createRunner();
      const created = await runner.create(
        harness.campaign('c1', { startAt: Date.now() + 3_600_000 }),
      );
      expect(created.run.status).toBe('scheduled');
      const results = await Promise.allSettled([runner.start('c1'), runner.start('c1')]);
      const won = results.filter((r) => r.status === 'fulfilled');
      const lost = results.filter((r) => r.status === 'rejected');
      expect(won).toHaveLength(1);
      expect(lost).toHaveLength(1);
      const error = (lost[0] as PromiseRejectedResult).reason;
      expect(error).toBeInstanceOf(CampaignConflictError);
      expect(error).toMatchObject({ campaignId: 'c1', status: 'running', operation: 'start' });
      expect((won[0] as PromiseFulfilledResult<{ runAttempt: number }>).value.runAttempt).toBe(1);
    });

    it('refuses an id that exists', async () => {
      harness = await startHarness();
      const runner = harness.createRunner();
      await runner.create(harness.campaign('c1'));
      await expect(runner.create(harness.campaign('c1'))).rejects.toMatchObject({
        name: 'CampaignConflictError',
        operation: 'create',
      });
    });

    it('refuses invalid input before storing anything', async () => {
      harness = await startHarness();
      const runner = harness.createRunner();
      const bad = { ...harness.campaign('c:1'), template: { name: '' } };
      const error = await runner.create(bad as never).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ValidationError);
      expect((error as ValidationError).issues.map((i) => i.path[0])).toEqual(
        expect.arrayContaining(['id', 'template']),
      );
      expect(await harness.store.getCampaign('c:1')).toBeUndefined();
      await expect(
        runner.create({ ...harness.campaign('c2'), startAt: 'soon' } as never),
      ).rejects.toBeInstanceOf(ValidationError);
      expect(await harness.store.getCampaign('c2')).toBeUndefined();
    });

    it('refuses client options for another phone number, storing nothing', async () => {
      harness = await startHarness();
      const refs: unknown[] = [];
      const runner = harness.createRunner({
        client: (ref) => {
          refs.push(ref);
          return { ...harness.client, phoneNumberId: '999' };
        },
      });
      const error = await runner
        .create(harness.campaign('c1', { tenantId: 'acme' }))
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(MynaError);
      expect(refs).toEqual([
        { campaignId: 'c1', tenantId: 'acme', phoneNumberId: harness.graph.phoneNumberId },
      ]);
      expect(await harness.store.getCampaign('c1')).toBeUndefined();

      const fixed = harness.createRunner({ client: { ...harness.client, phoneNumberId: '999' } });
      await expect(fixed.create(harness.campaign('c2'))).rejects.toBeInstanceOf(MynaError);
      expect(await harness.store.getCampaign('c2')).toBeUndefined();
    });

    it('keeps a campaign with a future start scheduled, and starts one with a past start at once', async () => {
      harness = await startHarness();
      harness.setAudience('past', recipients(2));
      const runner = harness.createRunner();
      await runner.run();
      const later = await runner.create(
        harness.campaign('later', { startAt: Date.now() + 60_000 }),
      );
      expect(later.run).toMatchObject({ status: 'scheduled', runAttempt: 0 });
      const past = await runner.create(harness.campaign('past', { startAt: new Date(0) }));
      expect(past.run).toMatchObject({ status: 'running', runAttempt: 1, pass: 1 });
      await waitForStatus(runner, 'past', 'completed');
      expect((await runner.get('later'))?.run.status).toBe('scheduled');
    });

    it('throws CampaignNotFoundError when starting a campaign that does not exist', async () => {
      harness = await startHarness();
      await expect(harness.createRunner().start('nope')).rejects.toBeInstanceOf(
        CampaignNotFoundError,
      );
    });

    it('halts before any send when reserve returns false', async () => {
      harness = await startHarness();
      harness.setAudience('c1', recipients(10));
      const runner = harness.createRunner({ hooks: { reserve: () => false } });
      await runner.run();
      const created = await runner.create(harness.campaign('c1'));
      expect(created.run).toMatchObject({
        status: 'halted',
        haltReason: { kind: 'reservation_refused' },
      });
      await sleep(100);
      expect(harness.graph.requests).toHaveLength(0);
      expect(created.counters.queued).toBe(0);
    });

    it('halts with the reason when the audience cannot be resolved or counted', async () => {
      harness = await startHarness();
      const runner = harness.createRunner({
        audience: (campaign) => {
          if (campaign.id === 'c1') throw new Error('contacts database is down');
          return { count: () => -1, async *[Symbol.asyncIterator]() {} };
        },
      });
      const first = await runner.create(harness.campaign('c1'));
      expect(first.run).toMatchObject({
        status: 'halted',
        haltReason: { kind: 'audience_failed', message: 'contacts database is down' },
      });
      const second = await runner.create(harness.campaign('c2'));
      expect(second.run.haltReason).toMatchObject({ kind: 'audience_failed' });
    });
  });

  describe('controls and reads', () => {
    it('refuses pause, resume and cancel from the wrong status', async () => {
      harness = await startHarness();
      const runner = harness.createRunner();
      await runner.create(harness.campaign('c1', { startAt: Date.now() + 60_000 }));
      await expect(runner.pause('c1')).rejects.toMatchObject({
        name: 'CampaignConflictError',
        status: 'scheduled',
        operation: 'pause',
      });
      await expect(runner.resume('c1')).rejects.toMatchObject({ operation: 'resume' });
      await runner.cancel('c1');
      await expect(runner.cancel('c1')).rejects.toMatchObject({
        status: 'cancelled',
        operation: 'cancel',
      });
      for (const call of [runner.pause, runner.resume, runner.cancel, runner.start]) {
        await expect(call.call(runner, 'nope')).rejects.toBeInstanceOf(CampaignNotFoundError);
      }
    });

    it('gets a campaign with its run and counters, or undefined', async () => {
      harness = await startHarness();
      const runner = harness.createRunner();
      expect(await runner.get('nope')).toBeUndefined();
      await runner.create(
        harness.campaign('c1', { startAt: Date.now() + 60_000, metadata: { owner: 'ops' } }),
      );
      expect(await runner.get('c1')).toMatchObject({
        id: 'c1',
        metadata: { owner: 'ops' },
        run: { status: 'scheduled' },
        counters: { queued: 0 },
      });
    });

    it('lists recipients by state, a page at a time', async () => {
      harness = await startHarness();
      harness.setAudience('c1', [...recipients(5), { to: 'not-a-number', key: 'bad' }]);
      const runner = harness.createRunner();
      await runner.run();
      await runner.create(harness.campaign('c1'));
      await waitForStatus(runner, 'c1', 'completed');
      const first = await runner.recipients('c1', { states: ['sent'], limit: 3 });
      expect(first.recipients.map((r) => r.key)).toEqual(['r0', 'r1', 'r2']);
      const second = await runner.recipients('c1', {
        states: ['sent'],
        limit: 3,
        cursor: first.cursor,
      });
      expect(second.recipients.map((r) => r.key)).toEqual(['r3', 'r4']);
      expect(second.cursor).toBeUndefined();
      const skipped = await runner.recipients('c1', { states: ['skipped'] });
      expect(skipped.recipients).toMatchObject([{ key: 'bad', reason: 'invalid_recipient' }]);
      await expect(runner.recipients('nope')).rejects.toBeInstanceOf(CampaignNotFoundError);
    });

    it('applies a status to the recipient its callback data names, and reports the change', async () => {
      harness = await startHarness();
      harness.setAudience('c1', recipients(3));
      const outcomes: Array<{ key: string; state: string; source: string }> = [];
      const runner = harness.createRunner({
        hooks: {
          onRecipientOutcome: (e) =>
            void outcomes.push({ key: e.recipientKey, state: e.state, source: e.source }),
        },
      });
      await runner.run();
      await runner.create(harness.campaign('c1'));
      await waitForStatus(runner, 'c1', 'completed');
      const to = recipient(1).to;
      const sent = harness.graph.accepted.find((m) => payloadOf(m).to === to);
      const update = {
        messageId: sent?.id ?? 'wamid.1',
        status: 'delivered',
        timestamp: '1790000000',
        callbackData: callbackDataFor(harness.graph, to),
      };
      expect(await runner.applyStatus(update)).toEqual({
        outcome: 'applied',
        campaignId: 'c1',
        recipientKey: 'r1',
        state: 'delivered',
      });
      expect(await runner.applyStatus(update)).toMatchObject({ outcome: 'unchanged' });
      expect(outcomes.filter((o) => o.source === 'status')).toEqual([
        { key: 'r1', state: 'delivered', source: 'status' },
      ]);
      expect((await runner.get('c1'))?.counters).toMatchObject({ sent: 3, delivered: 1 });

      expect(
        await runner.applyStatus({
          messageId: 'wamid.other',
          status: 'read',
          timestamp: 1,
          callbackData: 'order-42',
        }),
      ).toEqual({ outcome: 'ignored' });
      await expect(
        runner.applyStatus({ messageId: '', status: 'sent' } as never),
      ).rejects.toBeInstanceOf(ValidationError);
    });

    it('purges a finished campaign, and refuses one that has not finished', async () => {
      harness = await startHarness();
      harness.setAudience('c1', recipients(3));
      const runner = harness.createRunner();
      await runner.create(harness.campaign('c2', { startAt: Date.now() + 60_000 }));
      await expect(runner.purge('c2')).rejects.toBeInstanceOf(CampaignConflictError);
      await runner.run();
      await runner.create(harness.campaign('c1'));
      await waitForStatus(runner, 'c1', 'completed');
      await runner.purge('c1');
      expect(await runner.get('c1')).toBeUndefined();
      expect(await runner.get('c2')).toBeDefined();
      await expect(runner.purge('c1')).rejects.toBeInstanceOf(CampaignNotFoundError);
      await expect(runner.purge('c1:*')).rejects.toBeInstanceOf(CampaignNotFoundError);
    });

    it('refuses invalid options', async () => {
      harness = await startHarness();
      expect(() => harness.createRunner({ concurrency: 0 })).toThrow(ValidationError);
      expect(() => harness.createRunner({ audience: undefined as never })).toThrow(ValidationError);
    });

    it('runs once, and not after close', async () => {
      harness = await startHarness();
      const runner = harness.createRunner();
      await runner.run();
      await expect(runner.run()).rejects.toBeInstanceOf(MynaError);
      await runner.close({ timeoutMs: 500 });
      await expect(runner.run()).rejects.toBeInstanceOf(MynaError);
      await expect(runner.close()).resolves.toBeUndefined();
    });
  });

  describe('hooks', () => {
    it('never fail the run when every hook throws, and each failure reaches onError', async () => {
      harness = await startHarness();
      harness.setAudience('c1', recipients(20));
      const errors: CampaignErrorEvent[] = [];
      const boom = () => {
        throw new Error('hook failed');
      };
      const runner = harness.createRunner({
        progressIntervalMs: 0,
        hooks: {
          onProgress: boom,
          onRecipientOutcome: boom,
          onRunStateChange: boom,
          reserve: boom,
          settle: boom,
          onError: (event) => {
            errors.push(event);
            throw new Error('onError failed too');
          },
        },
      });
      await runner.run();
      await runner.create(harness.campaign('c1'));
      const done = await waitForStatus(runner, 'c1', 'completed');
      expect(done.counters.sent).toBe(20);
      const hooks = new Set(errors.map((e) => e.hook));
      for (const hook of ['onProgress', 'onRecipientOutcome', 'onRunStateChange', 'reserve']) {
        expect(hooks.has(hook as never)).toBe(true);
      }
      expect(errors.every((e) => e.source === 'hook' && e.campaignId === 'c1')).toBe(true);
    });

    it('never fail the run when every hook hangs, each one waited for at most hookTimeoutMs', async () => {
      harness = await startHarness();
      harness.setAudience('c1', recipients(20));
      const errors: CampaignErrorEvent[] = [];
      const hang = () => new Promise<never>(() => {});
      const runner = harness.createRunner({
        hookTimeoutMs: 100,
        hooks: {
          onProgress: hang,
          onRecipientOutcome: hang,
          onRunStateChange: hang,
          reserve: hang,
          settle: hang,
          onError: (event) => void errors.push(event),
        },
      });
      await runner.run();
      await runner.create(harness.campaign('c1'));
      const done = await waitForStatus(runner, 'c1', 'completed', 10_000);
      expect(done.counters.sent).toBe(20);
      const hooks = new Set(errors.map((e) => e.hook));
      for (const hook of ['onProgress', 'onRecipientOutcome', 'onRunStateChange', 'reserve']) {
        expect(hooks.has(hook as never)).toBe(true);
      }
    }, 15_000);

    it('calls reserve once per start, with the audience count', async () => {
      harness = await startHarness();
      harness.setAudience('c1', recipients(7));
      const calls: ReserveInput[] = [];
      const runner = harness.createRunner({
        hooks: { reserve: (input) => void calls.push(input) },
      });
      await runner.run();
      await runner.create(harness.campaign('c1', { tenantId: 'acme' }));
      await waitForStatus(runner, 'c1', 'completed');
      expect(calls).toEqual([
        {
          campaignId: 'c1',
          tenantId: 'acme',
          phoneNumberId: harness.graph.phoneNumberId,
          runAttempt: 1,
          count: 7,
        },
      ]);
    });

    it('reports progress at most once per interval, plus once per run change', async () => {
      harness = await startHarness();
      harness.setAudience('c1', recipients(150));
      const calls: Array<{ at: number; event: ProgressEvent }> = [];
      const changes: RunStateChangeEvent[] = [];
      const runner = harness.createRunner({
        concurrency: 2,
        progressIntervalMs: 200,
        client: { ...harness.client, fetch: slowFetch(10) },
        hooks: {
          onProgress: (event) => void calls.push({ at: Date.now(), event }),
          onRunStateChange: (event) => void changes.push(event),
        },
      });
      await runner.run();
      const started = Date.now();
      await runner.create(harness.campaign('c1'));
      await waitForStatus(runner, 'c1', 'completed');
      const elapsed = Date.now() - started;
      expect(elapsed).toBeGreaterThan(400);
      expect(calls.length).toBeLessThanOrEqual(Math.ceil(elapsed / 200) + changes.length + 1);
      expect(calls.length).toBeGreaterThanOrEqual(3);
      const running = calls.filter((c) => c.event.status === 'running');
      for (let i = 1; i < running.length; i += 1) {
        expect((running[i]?.at ?? 0) - (running[i - 1]?.at ?? 0)).toBeGreaterThanOrEqual(180);
      }
      const last = calls.at(-1)?.event;
      expect(last).toMatchObject({
        campaignId: 'c1',
        runAttempt: 1,
        status: 'completed',
        total: 150,
        counters: { queued: 150, sent: 150 },
      });
    });
  });
});

/** A `fetch` that waits `ms` before each request, to pace sends in tests. */
function slowFetch(ms: number): typeof fetch {
  return async (input, init) => {
    await sleep(ms);
    return fetch(input, init);
  };
}
