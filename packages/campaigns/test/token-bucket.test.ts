import { describe, expect, it, vi } from 'vitest';
import {
  type CampaignErrorEvent,
  MemoryTokenBucket,
  RedisTokenBucket,
  type RedisTokenBucketOptions,
  type TakeResult,
  type TokenBucket,
  type TokenRequest,
} from '../src/index.js';
import { bucketSize, createRateLimiter } from '../src/limits/rate-limiter.js';
import { manualClock } from './support/time.js';

const NUMBER = 'number:100000000000001';
const TENANT = 'tenant:acme';

function one(key: string, capacity: number, refillPerSecond: number): TokenRequest {
  return { buckets: [{ key, capacity, refillPerSecond }] };
}

/** Take as many tokens as the bucket grants right now. */
async function drain(bucket: TokenBucket, request: TokenRequest): Promise<number> {
  let granted = 0;
  while ((await bucket.take(request)).granted) granted += 1;
  return granted;
}

describe('MemoryTokenBucket', () => {
  it.each([
    [8, 72],
    [10, 90],
    [100, 900],
    [1, 4],
  ])('grants capacity %i at once, then one token per 1/%i s', async (capacity, refill) => {
    const clock = manualClock();
    const bucket = new MemoryTokenBucket({ now: clock.now });
    const request = one(NUMBER, capacity, refill);
    expect(await drain(bucket, request)).toBe(capacity);

    const refused = await bucket.take(request);
    const interval = Math.ceil(1000 / refill);
    expect(refused).toEqual({ granted: false, waitMs: interval, degraded: false });

    let granted = 0;
    for (let ms = 1; ms <= 2000; ms += 1) {
      clock.advance(1);
      granted += await drain(bucket, request);
      if (ms === 1000) expect(granted).toBe(Math.floor(refill));
    }
    expect(granted).toBe(Math.floor(2 * refill));
  });

  it('answers the wait until the next token', async () => {
    const clock = manualClock();
    const bucket = new MemoryTokenBucket({ now: clock.now });
    const request = one(NUMBER, 10, 90);
    await drain(bucket, request);
    clock.advance(5);
    expect((await bucket.take(request)).waitMs).toBe(Math.ceil((1 - 0.45) * (1000 / 90)));
    clock.advance(6);
    expect((await bucket.take(request)).granted).toBe(false);
    clock.advance(1);
    expect((await bucket.take(request)).granted).toBe(true);
  });

  it('never holds more than its capacity', async () => {
    const clock = manualClock();
    const bucket = new MemoryTokenBucket({ now: clock.now });
    const request = one(NUMBER, 8, 72);
    await drain(bucket, request);
    clock.advance(60_000);
    expect(await drain(bucket, request)).toBe(8);
  });

  it('sizes a bucket by each request', async () => {
    const clock = manualClock();
    const bucket = new MemoryTokenBucket({ now: clock.now });
    expect(await drain(bucket, one(NUMBER, 2, 10))).toBe(2);
    clock.advance(10_000);
    expect(await drain(bucket, one(NUMBER, 5, 10))).toBe(5);
    clock.advance(10_000);
    expect(await drain(bucket, one(NUMBER, 3, 10))).toBe(3);
  });

  it('grants nothing from a two-key take when either key is empty', async () => {
    const clock = manualClock();
    const bucket = new MemoryTokenBucket({ now: clock.now });
    const both: TokenRequest = {
      buckets: [
        { key: NUMBER, capacity: 5, refillPerSecond: 45 },
        { key: TENANT, capacity: 2, refillPerSecond: 8 },
      ],
    };
    expect(await drain(bucket, both)).toBe(2);
    const refused = await bucket.take(both);
    expect(refused).toEqual({ granted: false, waitMs: 125, degraded: false });
    expect(await drain(bucket, one(NUMBER, 5, 45))).toBe(3);

    clock.advance(124);
    expect((await bucket.take(both)).granted).toBe(false);
    clock.advance(1);
    expect(await bucket.take(both)).toMatchObject({ granted: true });
    expect(await drain(bucket, one(NUMBER, 5, 45))).toBe(4);
  });

  it('waits for the slowest bucket of a take', async () => {
    const clock = manualClock();
    const bucket = new MemoryTokenBucket({ now: clock.now });
    await drain(bucket, one('number:1', 1, 10));
    await drain(bucket, one('number:2', 1, 4));
    const result = await bucket.take({
      buckets: [
        { key: 'number:1', capacity: 1, refillPerSecond: 10 },
        { key: 'number:2', capacity: 1, refillPerSecond: 4 },
      ],
    });
    expect(result.waitMs).toBe(250);
  });

  it('takes one token from a bucket named twice', async () => {
    const bucket = new MemoryTokenBucket({ now: manualClock().now });
    const twice: TokenRequest = {
      buckets: [
        { key: NUMBER, capacity: 3, refillPerSecond: 1 },
        { key: NUMBER, capacity: 3, refillPerSecond: 1 },
      ],
    };
    expect(await drain(bucket, twice)).toBe(3);
  });

  it('grants an empty request', async () => {
    expect(await new MemoryTokenBucket().take({ buckets: [] })).toEqual({
      granted: true,
      waitMs: 0,
      degraded: false,
    });
  });

  it('holds a blocked bucket at zero until the block ends, then refills from zero', async () => {
    const clock = manualClock();
    const bucket = new MemoryTokenBucket({ now: clock.now });
    const request = one(NUMBER, 8, 72);
    await bucket.block(NUMBER, 2000);
    expect(await bucket.take(request)).toEqual({
      granted: false,
      waitMs: 2000 + Math.ceil(1000 / 72),
      degraded: false,
    });
    clock.advance(1999);
    expect((await bucket.take(request)).granted).toBe(false);
    clock.advance(1 + Math.ceil(1000 / 72));
    expect(await drain(bucket, request)).toBe(1);
  });

  it('keeps a longer block in place, extends a shorter one, and ignores empty ones', async () => {
    const clock = manualClock();
    const bucket = new MemoryTokenBucket({ now: clock.now });
    const request = one(NUMBER, 1, 1000);
    await bucket.block(NUMBER, 3000);
    await bucket.block(NUMBER, 1000);
    expect((await bucket.take(request)).waitMs).toBe(3001);
    await bucket.block(NUMBER, 5000);
    expect((await bucket.take(request)).waitMs).toBe(5001);
    await bucket.block('number:2', 0);
    await bucket.block('number:2', -5);
    expect((await bucket.take(one('number:2', 1, 1))).granted).toBe(true);
    await expect(bucket.block(NUMBER, Number.NaN)).rejects.toThrow(RangeError);
  });

  it('blocks only the bucket it names', async () => {
    const clock = manualClock();
    const bucket = new MemoryTokenBucket({ now: clock.now });
    await bucket.block(NUMBER, 1000);
    expect((await bucket.take(one(TENANT, 1, 1))).granted).toBe(true);
    expect(
      (
        await bucket.take({
          buckets: [
            { key: TENANT, capacity: 2, refillPerSecond: 1 },
            { key: NUMBER, capacity: 1, refillPerSecond: 1 },
          ],
        })
      ).granted,
    ).toBe(false);
  });

  it.each([
    ['an empty key', { key: '', capacity: 1, refillPerSecond: 1 }],
    ['a capacity below 1', { key: NUMBER, capacity: 0.5, refillPerSecond: 1 }],
    ['a refill of 0', { key: NUMBER, capacity: 1, refillPerSecond: 0 }],
    [
      'an infinite capacity',
      { key: NUMBER, capacity: Number.POSITIVE_INFINITY, refillPerSecond: 1 },
    ],
    ['a refill that is not a number', { key: NUMBER, capacity: 1, refillPerSecond: Number.NaN }],
  ])('refuses a request with %s', async (_name, entry) => {
    await expect(new MemoryTokenBucket().take({ buckets: [entry] })).rejects.toThrow(RangeError);
  });

  it('uses the real clock by default', async () => {
    const bucket = new MemoryTokenBucket();
    const request = one(NUMBER, 1, 20);
    expect((await bucket.take(request)).granted).toBe(true);
    const refused = await bucket.take(request);
    expect(refused.granted).toBe(false);
    expect(refused.waitMs).toBeGreaterThan(0);
    expect(refused.waitMs).toBeLessThanOrEqual(50);
  });
});

describe('bucket sizes from throughput', () => {
  it.each([
    [80, 8, 72],
    [100, 10, 90],
    [1000, 100, 900],
    [50, 5, 45],
    [5, 1, 4],
    [2, 1, 1],
    [1, 1, 1],
    [0.5, 1, 0.5],
  ])('throughput %d gives capacity %d and refill %d per second', (throughput, capacity, refill) => {
    expect(bucketSize(throughput)).toEqual({ capacity, refillPerSecond: refill });
  });

  it('keeps every one-second window at or under the throughput from 2 per second up', () => {
    for (const throughput of [2, 3, 10, 79, 80, 81, 250, 1000]) {
      const { capacity, refillPerSecond } = bucketSize(throughput);
      expect(capacity + refillPerSecond).toBeLessThanOrEqual(throughput);
    }
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])('refuses throughput %d', (throughput) => {
    expect(() => bucketSize(throughput)).toThrow(RangeError);
  });
});

describe('the rate limiter', () => {
  function recordingBucket(answers: TakeResult[] = []) {
    const takes: TokenRequest[] = [];
    const blocks: Array<[string, number]> = [];
    const bucket: TokenBucket = {
      take: async (request) => {
        takes.push(request);
        return answers.shift() ?? { granted: true, waitMs: 0, degraded: false };
      },
      block: async (key, durationMs) => void blocks.push([key, durationMs]),
    };
    return { bucket, takes, blocks };
  }

  it('sizes the number bucket for 80 messages per second by default', async () => {
    const { bucket, takes } = recordingBucket();
    const limiter = createRateLimiter({ bucket, rateLimit: {}, report: async () => {} });
    await limiter.take({ phoneNumberId: '100000000000001', tenantId: 'acme' });
    expect(takes).toEqual([
      { buckets: [{ key: 'number:100000000000001', capacity: 8, refillPerSecond: 72 }] },
    ]);
  });

  it('sizes the number bucket by a throughput per phone number', async () => {
    const { bucket, takes } = recordingBucket();
    const throughput = vi.fn((id: string) => (id === '2' ? 1000 : 80));
    const limiter = createRateLimiter({
      bucket,
      rateLimit: { throughput },
      report: async () => {},
    });
    await limiter.take({ phoneNumberId: '1' });
    await limiter.take({ phoneNumberId: '2' });
    expect(takes.map((t) => t.buckets[0])).toEqual([
      { key: 'number:1', capacity: 8, refillPerSecond: 72 },
      { key: 'number:2', capacity: 100, refillPerSecond: 900 },
    ]);
    expect(throughput).toHaveBeenCalledWith('2');
  });

  it('adds the tenant bucket when the campaign has a tenant and a tenant limit is set', async () => {
    const { bucket, takes } = recordingBucket();
    const limiter = createRateLimiter({
      bucket,
      rateLimit: { throughput: 100, tenantThroughput: (tenant) => (tenant === 'acme' ? 50 : 20) },
      report: async () => {},
    });
    await limiter.take({ phoneNumberId: '1', tenantId: 'acme' });
    await limiter.take({ phoneNumberId: '1' });
    await limiter.take({ phoneNumberId: '1', tenantId: 'other' });
    expect(takes).toEqual([
      {
        buckets: [
          { key: 'number:1', capacity: 10, refillPerSecond: 90 },
          { key: 'tenant:acme', capacity: 5, refillPerSecond: 45 },
        ],
      },
      { buckets: [{ key: 'number:1', capacity: 10, refillPerSecond: 90 }] },
      {
        buckets: [
          { key: 'number:1', capacity: 10, refillPerSecond: 90 },
          { key: 'tenant:other', capacity: 2, refillPerSecond: 18 },
        ],
      },
    ]);
  });

  it('blocks the phone number bucket', async () => {
    const { bucket, blocks } = recordingBucket();
    const limiter = createRateLimiter({ bucket, rateLimit: {}, report: async () => {} });
    await limiter.block('100000000000001', 2000);
    expect(blocks).toEqual([['number:100000000000001', 2000]]);
  });

  it('reports a degraded bucket once per outage', async () => {
    const degraded = { granted: true, waitMs: 0, degraded: true };
    const healthy = { granted: true, waitMs: 0, degraded: false };
    const { bucket } = recordingBucket([degraded, degraded, degraded, healthy, degraded, healthy]);
    const reports: CampaignErrorEvent[] = [];
    const limiter = createRateLimiter({
      bucket,
      rateLimit: {},
      report: async (event) => void reports.push(event),
    });
    const results: TakeResult[] = [];
    for (let i = 0; i < 6; i += 1) results.push(await limiter.take({ phoneNumberId: '1' }));
    expect(results.map((r) => r.degraded)).toEqual([true, true, true, false, true, false]);
    expect(reports).toHaveLength(2);
    expect(reports[0]).toMatchObject({ source: 'bucket' });
    expect(reports[0]?.error).toBeInstanceOf(Error);
  });

  it('refuses a throughput function that gives no positive number', async () => {
    const { bucket } = recordingBucket();
    const limiter = createRateLimiter({
      bucket,
      rateLimit: { throughput: () => 0 },
      report: async () => {},
    });
    await expect(limiter.take({ phoneNumberId: '1' })).rejects.toThrow(RangeError);
  });
});

/** A connection whose script calls fail as told, standing in for ioredis. */
function brokenConnection(mode: 'reject' | 'hang') {
  const call = (): Promise<unknown> =>
    mode === 'reject'
      ? Promise.reject(new Error('Connection is closed.'))
      : new Promise<unknown>(() => {});
  const evalsha = vi.fn(call);
  const connection = {
    evalsha,
    eval: vi.fn(call),
  } as unknown as RedisTokenBucketOptions['connection'];
  return { connection, evalsha };
}

/** Take `count` tokens one after another, sleeping as each refusal says; the elapsed ms. */
async function paced(bucket: TokenBucket, request: TokenRequest, count: number): Promise<number> {
  const started = Date.now();
  let granted = 0;
  while (granted < count) {
    const result = await bucket.take(request);
    if (result.granted) granted += 1;
    else await new Promise((resolve) => setTimeout(resolve, result.waitMs));
  }
  return Date.now() - started;
}

describe('RedisTokenBucket when Redis fails', () => {
  const request = one(NUMBER, 10, 90);

  it('answers from the in-process fallback, marked degraded, when calls reject', async () => {
    const bucket = new RedisTokenBucket({ connection: brokenConnection('reject').connection });
    const result = await bucket.take(request);
    expect(result).toEqual({ granted: true, waitMs: 0, degraded: true });
  });

  it('paces at a quarter of the rate when calls reject', async () => {
    const bucket = new RedisTokenBucket({ connection: brokenConnection('reject').connection });
    expect(await paced(bucket, request, 50)).toBeGreaterThanOrEqual(1500);
  }, 10_000);

  it('paces at the fallback rate when calls never answer', async () => {
    const { connection } = brokenConnection('hang');
    const bucket = new RedisTokenBucket({ connection, timeoutMs: 50, fallbackFraction: 0.5 });
    const started = Date.now();
    const first = await bucket.take(request);
    expect(first).toMatchObject({ granted: true, degraded: true });
    expect(Date.now() - started).toBeGreaterThanOrEqual(45);
    expect(await paced(bucket, request, 30)).toBeGreaterThanOrEqual(500);
  }, 10_000);

  it('does not wait on a failed Redis again until a second has passed', async () => {
    const { connection, evalsha } = brokenConnection('hang');
    const bucket = new RedisTokenBucket({ connection, timeoutMs: 50 });
    await bucket.take(request);
    const started = Date.now();
    for (let i = 0; i < 5; i += 1) await bucket.take(one(NUMBER, 100, 900));
    expect(Date.now() - started).toBeLessThan(45);
    expect(evalsha).toHaveBeenCalledTimes(1);
  });

  it('holds a block in process when Redis fails', async () => {
    const bucket = new RedisTokenBucket({ connection: brokenConnection('reject').connection });
    await expect(bucket.block(NUMBER, 1000)).resolves.toBeUndefined();
    const refused = await bucket.take(request);
    expect(refused.granted).toBe(false);
    expect(refused.degraded).toBe(true);
    expect(refused.waitMs).toBeGreaterThan(900);
  });

  it('is reported once by the rate limiter', async () => {
    const bucket = new RedisTokenBucket({ connection: brokenConnection('reject').connection });
    const reports: CampaignErrorEvent[] = [];
    const limiter = createRateLimiter({
      bucket,
      rateLimit: { throughput: 100 },
      report: async (event) => void reports.push(event),
    });
    for (let i = 0; i < 3; i += 1) await limiter.take({ phoneNumberId: '100000000000001' });
    expect(reports).toHaveLength(1);
  });

  it('refuses keys that are not bucket keys, and bad options', async () => {
    const bucket = new RedisTokenBucket({ connection: brokenConnection('reject').connection });
    await expect(bucket.take(one('anything', 1, 1))).rejects.toThrow(RangeError);
    await expect(bucket.block('number:a b', 10)).rejects.toThrow(RangeError);
    const { connection } = brokenConnection('reject');
    expect(() => new RedisTokenBucket({ connection, timeoutMs: 0 })).toThrow(RangeError);
    expect(() => new RedisTokenBucket({ connection, fallbackFraction: 0 })).toThrow(RangeError);
    expect(() => new RedisTokenBucket({ connection, fallbackFraction: 1.5 })).toThrow(RangeError);
    expect(() => new RedisTokenBucket({ connection, prefix: 'a*b' })).toThrow(RangeError);
    expect(
      () => new RedisTokenBucket({ connection: { lazyConnect: true, keyPrefix: 'x:' } }),
    ).toThrow(RangeError);
  });

  it('leaves a connection it was given open when it closes', async () => {
    const quit = vi.fn(async () => 'OK');
    const { connection } = brokenConnection('reject');
    Object.assign(connection, { quit, status: 'ready' });
    await new RedisTokenBucket({ connection }).close();
    expect(quit).not.toHaveBeenCalled();
  });

  it('grants an empty request without calling Redis', async () => {
    const { connection, evalsha } = brokenConnection('reject');
    const bucket = new RedisTokenBucket({ connection });
    expect(await bucket.take({ buckets: [] })).toEqual({
      granted: true,
      waitMs: 0,
      degraded: false,
    });
    expect(evalsha).not.toHaveBeenCalled();
  });
});
