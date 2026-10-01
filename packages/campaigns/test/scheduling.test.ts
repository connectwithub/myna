import { afterEach, describe, expect, it } from 'vitest';
import { enqueueJobId } from '../src/ids.js';
import {
  type Campaign,
  CampaignConflictError,
  type CampaignJob,
  type CampaignRecipient,
  type CampaignRunner,
  type JobResult,
  MemoryCampaignQueue,
  type RunStateChangeEvent,
} from '../src/index.js';
import { enqueueJob } from '../src/runner/enqueue.js';
import { pendingOf } from '../src/status.js';
import { acceptedTo, distinctCount, requestsTo } from './support/fake-graph.js';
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

/** A `fetch` that waits `ms` before each request, to pace sends in tests. */
function slowFetch(ms: number): typeof fetch {
  return async (input, init) => {
    await sleep(ms);
    return fetch(input, init);
  };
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
    { timeoutMs, message: `${campaignId} to be ${status}`, intervalMs: 5 },
  );
}

function lastAcceptedAt(harness: Harness): number {
  return Math.max(0, ...harness.graph.accepted.map((m) => m.acceptedAt.getTime()));
}

async function waitForAccepted(harness: Harness, count: number): Promise<void> {
  await waitFor(() => harness.graph.accepted.length >= count, {
    intervalMs: 2,
    message: `${count} accepted`,
  });
}

describe('scheduling and run control', () => {
  let harness: Harness;
  afterEach(() => harness.close());

  it('starts a scheduled campaign at its start time, not before', async () => {
    harness = await startHarness();
    harness.setAudience('c1', recipients(50));
    const runner = harness.createRunner({ tickMs: 200 });
    await runner.run();
    const startAt = Date.now() + 1500;
    await runner.create(harness.campaign('c1', { startAt }));
    await sleep(startAt - Date.now() - 100);
    expect(harness.graph.requests).toHaveLength(0);
    expect((await runner.get('c1'))?.run.status).toBe('scheduled');
    await waitFor(async () => (await runner.get('c1'))?.run.status !== 'scheduled', {
      timeoutMs: startAt + 700 - Date.now(),
      intervalMs: 5,
      message: 'the start',
    });
    expect(Date.now()).toBeGreaterThanOrEqual(startAt);
    const done = await waitForStatus(runner, 'c1', 'completed');
    expect(
      Math.min(...harness.graph.accepted.map((m) => m.acceptedAt.getTime())),
    ).toBeGreaterThanOrEqual(startAt);
    expect(harness.graph.accepted).toHaveLength(50);
    expect(distinctCount(acceptedTo(harness.graph))).toBe(50);
    expect(done.run.pass).toBe(1);
  }, 10_000);

  it('stops sending within one send per slot of a pause, and resumes with the rest', async () => {
    harness = await startHarness({ throughput: 100 });
    harness.setAudience('c1', recipients(200));
    const runner = harness.createRunner({ client: { ...harness.client, fetch: slowFetch(25) } });
    await runner.run();
    await runner.create(harness.campaign('c1'));
    await waitForAccepted(harness, 40);
    const paused = await runner.pause('c1');
    const pausedAt = Date.now();
    expect(paused).toMatchObject({ status: 'paused', pauseReason: 'manual' });
    await sleep(200);
    const before = (await runner.get('c1'))?.counters;
    await sleep(1000);
    expect((await runner.get('c1'))?.counters).toEqual(before);
    expect(lastAcceptedAt(harness)).toBeLessThanOrEqual(pausedAt + 200);
    expect(harness.graph.accepted.length).toBeLessThan(200);

    const resumed = await runner.resume('c1');
    expect(resumed).toMatchObject({ status: 'running', runAttempt: 1, pass: 2 });
    const done = await waitForStatus(runner, 'c1', 'completed');
    expect(harness.graph.accepted).toHaveLength(200);
    expect(distinctCount(acceptedTo(harness.graph))).toBe(200);
    expect(done.counters).toMatchObject({ queued: 200, sent: 200, skipped: 0 });
  }, 15_000);

  it('cancels: sending stops, the rest is skipped, and the campaign cannot resume', async () => {
    harness = await startHarness({ throughput: 100 });
    harness.setAudience('c1', recipients(200));
    const runner = harness.createRunner({ client: { ...harness.client, fetch: slowFetch(25) } });
    await runner.run();
    await runner.create(harness.campaign('c1'));
    await waitForAccepted(harness, 40);
    const cancelled = await runner.cancel('c1');
    const cancelledAt = Date.now();
    expect(cancelled.status).toBe('cancelled');
    await harness.queue.idle();
    await sleep(250);
    expect(lastAcceptedAt(harness)).toBeLessThanOrEqual(cancelledAt + 200);
    const after = await runner.get('c1');
    expect(after?.run.status).toBe('cancelled');
    const counters = after?.counters ?? { sent: 0, skipped: 0, queued: -1 };
    expect(counters.sent + counters.skipped).toBe(counters.queued);
    expect(counters.skipped).toBeGreaterThan(0);
    expect(counters.sent).toBe(harness.graph.accepted.length);
    await expect(runner.resume('c1')).rejects.toBeInstanceOf(CampaignConflictError);
  }, 15_000);

  it('never starts a scheduled campaign that was cancelled', async () => {
    harness = await startHarness();
    harness.setAudience('c1', recipients(5));
    const runner = harness.createRunner({ tickMs: 50 });
    await runner.run();
    await runner.create(harness.campaign('c1', { startAt: Date.now() + 200 }));
    await runner.cancel('c1');
    await sleep(500);
    expect((await runner.get('c1'))?.run).toMatchObject({ status: 'cancelled', runAttempt: 0 });
    expect(harness.graph.requests).toHaveLength(0);
  });

  it('reads the run before every send: a pause from a hook stops the very next send', async () => {
    harness = await startHarness();
    harness.setAudience('c1', recipients(30));
    let sent = 0;
    const runner: CampaignRunner = harness.createRunner({
      concurrency: 1,
      hooks: {
        onRecipientOutcome: async (event) => {
          if (event.state !== 'sent') return;
          sent += 1;
          if (sent === 10) await runner.pause('c1');
        },
      },
    });
    await runner.run();
    await runner.create(harness.campaign('c1'));
    await waitForStatus(runner, 'c1', 'paused');
    await harness.queue.idle();
    await sleep(100);
    expect(harness.graph.accepted).toHaveLength(10);
    await runner.resume('c1');
    await waitForStatus(runner, 'c1', 'completed');
    expect(harness.graph.accepted).toHaveLength(30);
    expect(distinctCount(acceptedTo(harness.graph))).toBe(30);
  });

  it('sends the resumed pass only to the audience as it is then, skipping removed recipients', async () => {
    harness = await startHarness();
    const original = recipients(60);
    harness.setAudience('c1', original);
    const runner = harness.createRunner({ client: { ...harness.client, fetch: slowFetch(20) } });
    await runner.run();
    await runner.create(harness.campaign('c1'));
    await waitForAccepted(harness, 15);
    await runner.pause('c1');
    await harness.queue.idle();

    const queued = await runner.recipients('c1', { states: ['queued'] });
    const removed = new Set(queued.recipients.slice(-10).map((r) => r.key));
    expect(removed.size).toBe(10);
    const added = recipients(10, 1000);
    harness.setAudience('c1', [...original.filter((r) => !removed.has(r.key ?? '')), ...added]);
    await runner.resume('c1');
    const done = await waitForStatus(runner, 'c1', 'completed');

    const accepted = acceptedTo(harness.graph);
    expect(accepted).toHaveLength(60);
    expect(distinctCount(accepted)).toBe(60);
    for (const r of added) expect(accepted).toContain(r.to);
    const skipped = await runner.recipients('c1', { states: ['skipped'] });
    expect(new Set(skipped.recipients.map((r) => r.key))).toEqual(removed);
    expect(skipped.recipients.every((r) => r.reason === 'not_in_audience')).toBe(true);
    expect(done.counters).toMatchObject({ queued: 70, sent: 60, skipped: 10 });
  });

  it('keeps pending recipients within maxOutstanding plus one batch', async () => {
    harness = await startHarness();
    harness.setAudience('c1', recipients(1000));
    const runner = harness.createRunner({ batchSize: 10, maxOutstanding: 50 });
    await runner.run();
    let most = 0;
    let sampling = true;
    const sampler = (async () => {
      while (sampling) {
        const counters = await harness.store.getCounters('c1');
        if (counters) most = Math.max(most, pendingOf(counters));
        await sleep(10);
      }
    })();
    await runner.create(harness.campaign('c1'));
    const done = await waitForStatus(runner, 'c1', 'completed', 20_000);
    sampling = false;
    await sampler;
    expect(done.counters).toMatchObject({ queued: 1000, sent: 1000 });
    expect(most).toBeGreaterThan(0);
    expect(most).toBeLessThanOrEqual(60);
    expect(distinctCount(acceptedTo(harness.graph))).toBe(1000);
  }, 25_000);

  it('applies backpressure with a single worker slot without stalling', async () => {
    harness = await startHarness();
    harness.setAudience('c1', recipients(120));
    const runner = harness.createRunner({ concurrency: 1, batchSize: 10, maxOutstanding: 20 });
    await runner.run();
    await runner.create(harness.campaign('c1'));
    const done = await waitForStatus(runner, 'c1', 'completed', 10_000);
    expect(done.counters.sent).toBe(120);
  });

  it('sends each recipient once when the enqueuer runs twice for the same pass', async () => {
    harness = await startHarness();
    const list = recipients(300);
    let gate: () => void = () => {};
    const halfway = new Promise<void>((resolve) => {
      gate = resolve;
    });
    let reads = 0;
    const queue = new RecordingQueue();
    const runner = harness.createRunner({
      queue,
      batchSize: 20,
      audience: () => ({
        count: () => list.length,
        async *[Symbol.asyncIterator]() {
          for (const [i, r] of list.entries()) {
            reads += 1;
            if (i === 150 && reads === 151) await halfway;
            yield r;
          }
        },
      }),
    });
    await runner.run();
    await runner.create(harness.campaign('c1'));
    const id = enqueueJobId('c1', 1, 1);
    await waitFor(() => reads >= 151, { message: 'the enqueuer to reach the middle' });
    expect(queue.stall(id)).toBe(true);
    await queue.add([enqueueJob({ campaignId: 'c1', runAttempt: 1, pass: 1 }, 5)]);
    await waitFor(() => reads >= 301, { message: 'the second delivery to read past the middle' });
    gate();
    const done = await waitForStatus(runner, 'c1', 'completed');
    await queue.idle();
    await queue.add([enqueueJob({ campaignId: 'c1', runAttempt: 1, pass: 1 }, 5)]);
    await queue.idle();

    const accepted = acceptedTo(harness.graph);
    expect(accepted).toHaveLength(300);
    expect(distinctCount(accepted)).toBe(300);
    const sends = queue.delivered.filter((job) => job.name === 'send').map((job) => job.id);
    expect(sends).toHaveLength(300);
    expect(distinctCount(sends)).toBe(300);
    expect(queue.delivered.filter((job) => job.id === id).length).toBeGreaterThanOrEqual(3);
    expect(done.counters).toMatchObject({ queued: 300, sent: 300 });
    expect((await runner.get('c1'))?.counters).toMatchObject({ queued: 300, sent: 300 });
  });

  it('defers sends during a rate-limit pause and goes on once it ends', async () => {
    harness = await startHarness();
    harness.setAudience('c1', recipients(100));
    const changes: RunStateChangeEvent[] = [];
    const runner = harness.createRunner({
      client: { ...harness.client, fetch: slowFetch(10) },
      hooks: { onRunStateChange: (event) => void changes.push(event) },
    });
    await runner.run();
    await runner.create(harness.campaign('c1'));
    await waitForAccepted(harness, 20);
    const resumeAt = Date.now() + 600;
    const paused = await harness.store.transitionRun('c1', {
      kind: 'pause-for-limit',
      resumeAt,
      runAttempt: 1,
    });
    expect(paused?.status).toBe('paused');
    const pausedAt = Date.now();
    const done = await waitForStatus(runner, 'c1', 'completed');
    const during = harness.graph.accepted.filter((m) => {
      const at = m.acceptedAt.getTime();
      return at > pausedAt + 100 && at < resumeAt;
    });
    expect(during).toHaveLength(0);
    expect(done.counters.sent).toBe(100);
    expect(distinctCount(acceptedTo(harness.graph))).toBe(100);
    expect(changes.filter((c) => c.from === 'paused' && c.to === 'running')).toHaveLength(1);
  });

  it('ends a rate-limit pause from the tick, and re-adds the enqueuer of a start cut short', async () => {
    harness = await startHarness();
    harness.setAudience('c1', recipients(20));
    const runner = harness.createRunner({ tickMs: 50, hookTimeoutMs: 100 });
    await runner.create(harness.campaign('c1', { startAt: Date.now() + 60_000 }));
    await harness.store.transitionRun('c1', { kind: 'start' });
    await harness.store.transitionRun('c1', {
      kind: 'pause-for-limit',
      resumeAt: Date.now() + 200,
      runAttempt: 1,
    });
    await runner.run();
    const done = await waitForStatus(runner, 'c1', 'completed');
    expect(done.run).toMatchObject({ runAttempt: 1, pass: 1, total: 20 });
    expect(harness.graph.accepted).toHaveLength(20);
  });

  it('halts the run when the audience cannot be read, after its retries', async () => {
    harness = await startHarness();
    const runner = harness.createRunner({
      maxAttempts: 2,
      audience: () => ({
        count: () => 3,
        [Symbol.asyncIterator]() {
          let n = 0;
          return {
            next: async () => {
              n += 1;
              if (n > 1) throw new Error('cursor lost');
              return { done: false, value: recipient(0) as CampaignRecipient };
            },
          };
        },
      }),
    });
    await runner.run();
    await runner.create(harness.campaign('c1'));
    const halted = await waitForStatus(runner, 'c1', 'halted', 5000);
    expect(halted.run.haltReason).toEqual({ kind: 'audience_failed', message: 'cursor lost' });
    expect(requestsTo(harness.graph, recipient(0).to).length).toBeLessThanOrEqual(1);
  });
});
