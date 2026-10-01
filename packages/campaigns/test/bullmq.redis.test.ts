import { afterEach, expect, it } from 'vitest';
import {
  BullMqCampaignQueue,
  type Campaign,
  type CampaignJob,
  type CampaignRunner,
  type CampaignStore,
  type JobResult,
  RedisCampaignStore,
} from '../src/index.js';
import { acceptedTo, distinctCount } from './support/fake-graph.js';
import { type Harness, recipients, startHarness } from './support/harness.js';
import { describeWithRedis, type RedisScope, useRedisScope } from './support/redis.js';
import { sleep, waitFor } from './support/time.js';

const done: JobResult = { kind: 'done' };

/** A BullMQ queue that records every job it hands to the handler. */
class RecordingBullMqQueue extends BullMqCampaignQueue {
  readonly delivered: Array<CampaignJob & { readonly at: number }> = [];

  override async process(
    handler: (job: CampaignJob) => Promise<JobResult>,
    options: { readonly concurrency: number },
  ): Promise<void> {
    return super.process(async (job) => {
      this.delivered.push({ ...job, at: Date.now() });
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
  timeoutMs = 10_000,
): Promise<Campaign> {
  return waitFor(
    async () => {
      const campaign = await runner.get(campaignId);
      return campaign?.run.status === status ? campaign : undefined;
    },
    { timeoutMs, message: `${campaignId} to be ${status}`, intervalMs: 5 },
  );
}

describeWithRedis('BullMqCampaignQueue on Redis', () => {
  const scope = useRedisScope();
  const queues: BullMqCampaignQueue[] = [];
  afterEach(async () => {
    await Promise.allSettled(queues.splice(0).map((q) => q.close({ timeoutMs: 1000 })));
  });

  function queueOn(s: RedisScope, kind: 'url' | 'connection' = 'connection') {
    const queue = new RecordingBullMqQueue({
      connection: kind === 'url' ? s.url : s.redis,
      queueName: s.queueName,
      prefix: s.prefix,
    });
    queues.push(queue);
    return queue;
  }

  async function processing(
    answer: (job: CampaignJob, deliveries: CampaignJob[]) => JobResult | Promise<JobResult>,
    concurrency = 4,
  ) {
    const queue = queueOn(scope());
    await queue.process(async (job) => answer(job, queue.delivered), { concurrency });
    return queue;
  }

  const key = (s: RedisScope, part: string) => `${s.prefix}:${s.queueName}:${part}`;

  it('opens its own connection from a URL or options and closes it; leaves one it was given open', async () => {
    const s = scope();
    const { hostname, port } = new URL(s.url);
    for (const connection of [s.url, { host: hostname, port: Number(port || 6379) }]) {
      const queue = new BullMqCampaignQueue({
        connection,
        queueName: s.queueName,
        prefix: s.prefix,
      });
      const seen: string[] = [];
      await queue.process(
        async (job) => {
          seen.push(job.id);
          return done;
        },
        { concurrency: 1 },
      );
      await queue.add([{ id: 'j1', name: 'send', data: {} }]);
      await waitFor(() => seen.length === 1);
      await queue.close();
    }
    const given = s.connect();
    const queue = new BullMqCampaignQueue({
      connection: given,
      queueName: s.queueName,
      prefix: s.prefix,
    });
    await queue.add([{ id: 'j2', name: 'send', data: {} }]);
    await queue.close();
    expect(given.status).toBe('ready');
    expect(await given.exists(key(s, 'j2'))).toBe(1);
  });

  it('ignores an id that is waiting or running, and takes it again once its job is done', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const queue = await processing(async () => {
      await gate;
      return done;
    });
    await queue.add([{ id: 'j1', name: 'send', data: { n: 1 } }]);
    await waitFor(() => queue.delivered.length === 1);
    await queue.add([
      { id: 'j1', name: 'send', data: { n: 2 } },
      { id: 'j2', name: 'send', data: { n: 3 } },
    ]);
    release();
    await waitFor(() => queue.delivered.length === 2);
    await sleep(200);
    expect(queue.delivered.map((d) => [d.id, d.data])).toEqual([
      ['j1', { n: 1 }],
      ['j2', { n: 3 }],
    ]);
    await queue.add([{ id: 'j1', name: 'send', data: { n: 4 } }]);
    await waitFor(() => queue.delivered.length === 3);
    expect(queue.delivered[2]?.data).toEqual({ n: 4 });
  });

  it('counts failed attempts, waits the delay each retry asks for, and removes the job after its last', async () => {
    const queue = await processing((job) => ({
      kind: 'retry',
      delayMs: 150 * (job.attemptsMade + 1),
    }));
    await queue.add([{ id: 'j1', name: 'send', data: {}, attempts: 3 }]);
    await waitFor(() => queue.delivered.length === 3);
    await sleep(300);
    const d = queue.delivered;
    expect(d.map((job) => job.attemptsMade)).toEqual([0, 1, 2]);
    expect(d.every((job) => job.attempts === 3)).toBe(true);
    const gaps = [(d[1]?.at ?? 0) - (d[0]?.at ?? 0), (d[2]?.at ?? 0) - (d[1]?.at ?? 0)];
    expect(gaps[0]).toBeGreaterThanOrEqual(140);
    expect(gaps[1]).toBeGreaterThanOrEqual(290);
    expect(d).toHaveLength(3);
    const s = scope();
    expect(await s.redis.zcard(key(s, 'failed'))).toBe(0);
    expect(await s.redis.exists(key(s, 'j1'))).toBe(0);
  });

  it('leaves attempts made unchanged when a job is deferred, and runs it no earlier than asked', async () => {
    const queue = await processing((_, all) =>
      all.length < 3 ? { kind: 'defer', untilMs: Date.now() + 150 } : done,
    );
    await queue.add([{ id: 'j1', name: 'send', data: {}, attempts: 1 }]);
    await waitFor(() => queue.delivered.length === 3);
    const d = queue.delivered;
    expect(d.map((job) => job.attemptsMade)).toEqual([0, 0, 0]);
    expect((d[1]?.at ?? 0) - (d[0]?.at ?? 0)).toBeGreaterThanOrEqual(140);
  });

  it('retries a job whose handler threw after the growing backoff, spending an attempt', async () => {
    const queue = await processing((job) => {
      if (job.attemptsMade === 0) throw new Error('boom');
      return done;
    });
    await queue.add([{ id: 'j1', name: 'send', data: {}, attempts: 2 }]);
    await waitFor(() => queue.delivered.length === 2, { timeoutMs: 5000 });
    const d = queue.delivered;
    expect(d.map((job) => job.attemptsMade)).toEqual([0, 1]);
    expect((d[1]?.at ?? 0) - (d[0]?.at ?? 0)).toBeGreaterThanOrEqual(950);
  });

  it('accepts every character a recipient key may hold in a send job id', async () => {
    const queue = await processing(() => done);
    await queue.add([{ id: 's|c1|1|a.b@c+d=e', name: 'send', data: { x: 1 }, attempts: 5 }]);
    await waitFor(() => queue.delivered.length === 1);
    expect(queue.delivered[0]).toMatchObject({ id: 's|c1|1|a.b@c+d=e', name: 'send', attempts: 5 });
  });

  it('runs a schedule once per interval across processes, however often it is upserted', async () => {
    const s = scope();
    const first = queueOn(s);
    const second = queueOn(s, 'url');
    for (const queue of [first, second]) {
      await queue.process(async () => done, { concurrency: 2 });
    }
    await first.every('tick', 200, { n: 1 });
    await second.every('tick', 200, { n: 1 });
    await first.every('tick', 200, { n: 1 });
    const started = Date.now();
    await sleep(1100);
    const ticks = [...first.delivered, ...second.delivered].filter((d) => d.name === 'tick');
    const elapsed = Date.now() - started;
    expect(ticks.length).toBeGreaterThanOrEqual(3);
    expect(ticks.length).toBeLessThanOrEqual(Math.ceil(elapsed / 200) + 2);
    expect(ticks.every((t) => (t.data as { n?: number }).n === 1)).toBe(true);
    expect(await s.redis.zcard(key(s, 'repeat'))).toBe(1);
  });

  it('waits for running jobs on close, and gives up on them after the timeout', async () => {
    let finished = false;
    const patient = await processing(async () => {
      await sleep(300);
      finished = true;
      return done;
    });
    await patient.add([{ id: 'j1', name: 'send', data: {} }]);
    await waitFor(() => patient.delivered.length === 1);
    await patient.close({ timeoutMs: 5000 });
    expect(finished).toBe(true);

    const stuck = await processing(() => new Promise<JobResult>(() => {}));
    await stuck.add([{ id: 'j2', name: 'send', data: {} }]);
    await waitFor(() => stuck.delivered.length === 1);
    const closing = Date.now();
    await stuck.close({ timeoutMs: 300 });
    expect(Date.now() - closing).toBeLessThan(3000);
    await expect(stuck.add([{ id: 'j3', name: 'send', data: {} }])).rejects.toThrow(/closed/);
  });
});

for (const storeKind of ['memory', 'redis'] as const) {
  describeWithRedis(`CampaignRunner on BullMQ, with the ${storeKind} store`, () => {
    const scope = useRedisScope();
    let harness: Harness;
    afterEach(() => harness.close());

    function queueOn(s: RedisScope) {
      return new RecordingBullMqQueue({
        connection: s.redis,
        queueName: s.queueName,
        prefix: s.prefix,
      });
    }

    /** The store a runner gets: the harness's memory store, or a Redis store under the test's prefix. */
    function storeOn(s: RedisScope): CampaignStore {
      return storeKind === 'memory'
        ? harness.store
        : new RedisCampaignStore({ connection: s.redis, prefix: s.prefix });
    }

    it('sends to each recipient once and completes, with the fixed send job ids', async () => {
      harness = await startHarness();
      harness.setAudience('c1', recipients(100));
      const s = scope();
      const queue = queueOn(s);
      const runner = harness.createRunner({ queue, store: storeOn(s) });
      await runner.run();
      await runner.create(harness.campaign('c1'));
      const doneCampaign = await waitForStatus(runner, 'c1', 'completed');
      expect(doneCampaign.counters).toMatchObject({ queued: 100, sent: 100 });
      expect(harness.graph.accepted).toHaveLength(100);
      expect(distinctCount(acceptedTo(harness.graph))).toBe(100);
      const sends = queue.delivered.filter((job) => job.name === 'send');
      for (const job of sends) expect(job.id).toMatch(/^s\|c1\|1\|r\d{1,3}$/);
      expect(distinctCount(sends.map((job) => job.id))).toBe(100);
    }, 15_000);

    it('sends 1,000 recipients in under 10 s', async () => {
      harness = await startHarness({ throughput: 1000 });
      harness.setAudience('c1', recipients(1000));
      const s = scope();
      const runner = harness.createRunner({ queue: queueOn(s), store: storeOn(s) });
      await runner.run();
      const started = Date.now();
      await runner.create(harness.campaign('c1'));
      await waitForStatus(runner, 'c1', 'completed', 15_000);
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(harness.graph.accepted).toHaveLength(1000);
      expect(distinctCount(acceptedTo(harness.graph))).toBe(1000);
    }, 20_000);

    it('starts a scheduled campaign once from two runners sharing the queue', async () => {
      harness = await startHarness();
      harness.setAudience('c1', recipients(50));
      const s = scope();
      const runners = [
        harness.createRunner({ queue: queueOn(s), store: storeOn(s), tickMs: 200 }),
        harness.createRunner({ queue: queueOn(s), store: storeOn(s), tickMs: 200 }),
      ];
      for (const runner of runners) await runner.run();
      const startAt = Date.now() + 1500;
      const [first] = runners as [CampaignRunner, CampaignRunner];
      await first.create(harness.campaign('c1', { startAt }));
      await sleep(startAt - Date.now() - 100);
      expect(harness.graph.requests).toHaveLength(0);
      await waitFor(async () => (await first.get('c1'))?.run.status !== 'scheduled', {
        timeoutMs: startAt + 700 - Date.now(),
        intervalMs: 5,
        message: 'the start',
      });
      const finished = await waitForStatus(first, 'c1', 'completed');
      expect(finished.run).toMatchObject({ runAttempt: 1, pass: 1 });
      expect(harness.graph.accepted).toHaveLength(50);
      expect(distinctCount(acceptedTo(harness.graph))).toBe(50);
      expect(
        Math.min(...harness.graph.accepted.map((m) => m.acceptedAt.getTime())),
      ).toBeGreaterThanOrEqual(startAt);
    }, 15_000);

    it('closes gracefully mid-run, and a new runner finishes the run', async () => {
      harness = await startHarness({ throughput: 100 });
      harness.setAudience('c1', recipients(500));
      const s = scope();
      const store = storeOn(s);
      const client = { ...harness.client, fetch: slowFetch(40) };
      const first = harness.createRunner({ queue: queueOn(s), store, client });
      await first.run();
      await first.create(harness.campaign('c1'));
      await sleep(1000);
      const closing = Date.now();
      await first.close();
      expect(Date.now() - closing).toBeLessThan(5000);
      const sending = await store.listRecipients('c1', { states: ['sending'] });
      expect(sending.recipients).toHaveLength(0);
      const midway = harness.graph.accepted.length;
      expect(midway).toBeGreaterThan(0);
      expect(midway).toBeLessThan(500);

      const second = harness.createRunner({ queue: queueOn(s), store: storeOn(s) });
      await second.run();
      const finished = await waitForStatus(second, 'c1', 'completed', 15_000);
      expect(finished.counters).toMatchObject({ queued: 500, sent: 500, unknown: 0 });
      expect(harness.graph.accepted).toHaveLength(500);
      expect(distinctCount(acceptedTo(harness.graph))).toBe(500);
    }, 25_000);
  });
}
