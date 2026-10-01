import { afterEach, describe, expect, it } from 'vitest';
import { type CampaignJob, type JobResult, MemoryCampaignQueue } from '../src/index.js';
import { sleep, waitFor } from './support/time.js';

const done: JobResult = { kind: 'done' };

describe('MemoryCampaignQueue', () => {
  let queue: MemoryCampaignQueue;
  afterEach(() => queue.close({ timeoutMs: 500 }));

  /** A queue that records every delivery and answers with `answer`. */
  async function recording(
    answer: (job: CampaignJob, deliveries: CampaignJob[]) => JobResult | Promise<JobResult> = () =>
      done,
    concurrency = 4,
  ) {
    queue = new MemoryCampaignQueue();
    const deliveries: CampaignJob[] = [];
    await queue.process(
      async (job) => {
        deliveries.push(job);
        return answer(job, deliveries);
      },
      { concurrency },
    );
    return deliveries;
  }

  it('ignores an id that is waiting or running, and takes it again once its job is done', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const deliveries = await recording(async () => {
      await gate;
      return done;
    });
    await queue.add([{ id: 'j1', name: 'send', data: { n: 1 } }]);
    await queue.add([{ id: 'j1', name: 'send', data: { n: 2 } }]);
    await queue.add([
      { id: 'j1', name: 'send', data: { n: 3 } },
      { id: 'j2', name: 'send', data: {} },
    ]);
    release();
    await queue.idle();
    expect(deliveries.map((d) => [d.id, d.data])).toEqual([
      ['j1', { n: 1 }],
      ['j2', {}],
    ]);

    await queue.add([{ id: 'j1', name: 'send', data: { n: 4 } }]);
    await queue.idle();
    expect(deliveries.map((d) => d.data)).toContainEqual({ n: 4 });
    expect(deliveries).toHaveLength(3);
  });

  it('counts attempts made: 0 on the first run, n after n retries', async () => {
    const deliveries = await recording((job) =>
      job.attemptsMade < 3 ? { kind: 'retry', delayMs: 5 } : done,
    );
    await queue.add([{ id: 'j1', name: 'send', data: {}, attempts: 5 }]);
    await queue.idle();
    expect(deliveries.map((d) => d.attemptsMade)).toEqual([0, 1, 2, 3]);
    expect(deliveries.every((d) => d.attempts === 5)).toBe(true);
  });

  it('leaves attempts made unchanged when a job is deferred', async () => {
    const deliveries = await recording((_, all) =>
      all.length < 3 ? { kind: 'defer', untilMs: Date.now() + 5 } : done,
    );
    await queue.add([{ id: 'j1', name: 'send', data: {}, attempts: 1 }]);
    await queue.idle();
    expect(deliveries.map((d) => d.attemptsMade)).toEqual([0, 0, 0]);
  });

  it('runs a deferred job no earlier than asked', async () => {
    const times: number[] = [];
    await recording((_, all) => {
      times.push(Date.now());
      return all.length === 1 ? { kind: 'defer', untilMs: Date.now() + 120 } : done;
    });
    await queue.add([{ id: 'j1', name: 'send', data: {} }]);
    await queue.idle();
    expect((times[1] ?? 0) - (times[0] ?? 0)).toBeGreaterThanOrEqual(110);
  });

  it('removes a job that asks for a retry on its last attempt', async () => {
    const deliveries = await recording(() => ({ kind: 'retry', delayMs: 1 }));
    await queue.add([{ id: 'j1', name: 'send', data: {}, attempts: 3 }]);
    await queue.idle();
    expect(deliveries.map((d) => d.attemptsMade)).toEqual([0, 1, 2]);
    await queue.add([{ id: 'j1', name: 'send', data: {}, attempts: 1 }]);
    await queue.idle();
    expect(deliveries).toHaveLength(4);
  });

  it('spends an attempt when the handler throws, and runs the job again after a backoff', async () => {
    const times: number[] = [];
    const deliveries = await recording((job) => {
      times.push(Date.now());
      if (job.attemptsMade === 0) throw new Error('boom');
      return done;
    });
    await queue.add([{ id: 'j1', name: 'send', data: {}, attempts: 2 }]);
    await queue.idle();
    expect(deliveries.map((d) => d.attemptsMade)).toEqual([0, 1]);
    expect((times[1] ?? 0) - (times[0] ?? 0)).toBeGreaterThanOrEqual(950);
  });

  it('drops a job whose handler throws on its only attempt', async () => {
    const deliveries = await recording(() => {
      throw new Error('boom');
    });
    await queue.add([{ id: 'j1', name: 'send', data: {} }]);
    await queue.idle();
    expect(deliveries).toHaveLength(1);
  });

  it('delivers a stalled job again while the first delivery still runs, and ignores the first result', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const deliveries = await recording(async (_, all) => {
      if (all.length === 1) {
        await gate;
        return { kind: 'retry', delayMs: 1 };
      }
      return done;
    });
    await queue.add([{ id: 'j1', name: 'send', data: {}, attempts: 3 }]);
    await waitFor(() => deliveries.length === 1);
    expect(queue.stall('j1')).toBe(true);
    await waitFor(() => deliveries.length === 2);
    expect(deliveries.map((d) => d.attemptsMade)).toEqual([0, 0]);
    release();
    await queue.idle();
    expect(deliveries).toHaveLength(2);
  });

  it('stalls only a running job', async () => {
    await recording();
    expect(queue.stall('nope')).toBe(false);
    await queue.add([{ id: 'later', name: 'send', data: {}, delayMs: 1000 }]);
    expect(queue.stall('later')).toBe(false);
  });

  it('runs at most `concurrency` jobs at once', async () => {
    let running = 0;
    let most = 0;
    await recording(async () => {
      running += 1;
      most = Math.max(most, running);
      await sleep(5);
      running -= 1;
      return done;
    }, 3);
    await queue.add(
      Array.from({ length: 20 }, (_, i) => ({ id: `j${i}`, name: 'send', data: {} })),
    );
    await queue.idle();
    expect(most).toBe(3);
  });

  it('waits for a delayed job before it is idle, and runs it no earlier than its delay', async () => {
    const times: number[] = [];
    await recording(() => {
      times.push(Date.now());
      return done;
    });
    const added = Date.now();
    await queue.add([{ id: 'j1', name: 'send', data: {}, delayMs: 100 }]);
    await queue.idle();
    expect(times).toHaveLength(1);
    expect((times[0] ?? 0) - added).toBeGreaterThanOrEqual(95);
  });

  it('passes data through JSON, as a Redis queue would', async () => {
    const deliveries = await recording();
    const when = new Date(0);
    await queue.add([{ id: 'j1', name: 'send', data: { when, skip: undefined, list: [1, 'a'] } }]);
    await queue.idle();
    expect(deliveries[0]?.data).toEqual({ when: when.toISOString(), list: [1, 'a'] });
  });

  it('runs a scheduled job every interval, one occurrence at a time, and replaces a schedule by name', async () => {
    const deliveries = await recording();
    await queue.every('tick', 20, { n: 1 });
    await waitFor(() => deliveries.length >= 3);
    expect(deliveries.every((d) => d.name === 'tick' && d.attempts === 1)).toBe(true);
    await queue.every('tick', 20, { n: 2 });
    await waitFor(() => deliveries.some((d) => (d.data as { n: number }).n === 2));
    await queue.idle();
  });

  it('is idle while only a schedule remains', async () => {
    await recording();
    await queue.every('tick', 1000);
    await queue.idle();
  });

  it('stops scheduling and waits for running jobs when closed', async () => {
    let finished = 0;
    const deliveries = await recording(async () => {
      await sleep(50);
      finished += 1;
      return done;
    });
    await queue.every('tick', 10);
    await queue.add([{ id: 'j1', name: 'send', data: {} }]);
    await waitFor(() => deliveries.length >= 1);
    await queue.close({ timeoutMs: 1000 });
    const count = deliveries.length;
    expect(finished).toBe(count);
    await sleep(40);
    expect(deliveries).toHaveLength(count);
    await expect(queue.add([{ id: 'j2', name: 'send', data: {} }])).rejects.toThrow(/closed/);
  });

  it('gives up waiting for running jobs after the close timeout', async () => {
    await recording(() => new Promise<JobResult>(() => {}));
    await queue.add([{ id: 'j1', name: 'send', data: {} }]);
    const started = Date.now();
    await queue.close({ timeoutMs: 50 });
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('refuses a second handler and a bad concurrency or interval', async () => {
    await recording();
    await expect(queue.process(async () => done, { concurrency: 1 })).rejects.toThrow(/already/);
    const other = new MemoryCampaignQueue();
    await expect(other.process(async () => done, { concurrency: 0 })).rejects.toThrow(RangeError);
    await expect(other.every('tick', 0)).rejects.toThrow(RangeError);
    await other.close();
  });

  it('holds jobs added before a handler, and runs them once it starts', async () => {
    queue = new MemoryCampaignQueue();
    await queue.add([{ id: 'j1', name: 'send', data: {} }]);
    const seen: string[] = [];
    await queue.process(
      async (job) => {
        seen.push(job.id);
        return done;
      },
      { concurrency: 1 },
    );
    await queue.idle();
    expect(seen).toEqual(['j1']);
  });
});
