import { expect, it } from 'vitest';
import {
  type CampaignErrorEvent,
  RedisTokenBucket,
  type TokenBucket,
  type TokenRequest,
} from '../src/index.js';
import { createRateLimiter } from '../src/limits/rate-limiter.js';
import { describeWithRedis, type RedisScope, useRedisScope } from './support/redis.js';
import { sleep } from './support/time.js';

type Redis = RedisScope['redis'];

const NUMBER = 'number:100000000000001';
const TENANT = 'tenant:acme';

function one(key: string, capacity: number, refillPerSecond: number): TokenRequest {
  return { buckets: [{ key, capacity, refillPerSecond }] };
}

async function drain(bucket: TokenBucket, request: TokenRequest): Promise<number> {
  let granted = 0;
  while ((await bucket.take(request)).granted) granted += 1;
  return granted;
}

/** Take `count` tokens one after another, sleeping as each refusal says; the grant times. */
async function paced(bucket: TokenBucket, request: TokenRequest, count: number): Promise<number[]> {
  const times: number[] = [];
  while (times.length < count) {
    const result = await bucket.take(request);
    if (result.granted) times.push(Date.now());
    else await sleep(result.waitMs);
  }
  return times;
}

/** The most entries of `times` inside any window of `windowMs`. */
function busiestWindow(times: ReadonlyArray<number>, windowMs = 1000): number {
  const sorted = [...times].sort((a, b) => a - b);
  let best = 0;
  let start = 0;
  for (let end = 0; end < sorted.length; end += 1) {
    while ((sorted[end] as number) - (sorted[start] as number) >= windowMs) start += 1;
    best = Math.max(best, end - start + 1);
  }
  return best;
}

/** A connection whose script calls can be made to reject or hang, standing in for an outage. */
function switchable(redis: Redis): {
  connection: Redis;
  set(mode: 'ok' | 'reject' | 'hang'): void;
} {
  let mode: 'ok' | 'reject' | 'hang' = 'ok';
  const failing = (): Promise<unknown> =>
    mode === 'reject'
      ? Promise.reject(new Error('Connection is closed.'))
      : new Promise<unknown>(() => {});
  const connection = new Proxy(redis, {
    get(target, property) {
      if ((property === 'evalsha' || property === 'eval') && mode !== 'ok') return failing;
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return {
    connection,
    set(next) {
      mode = next;
    },
  };
}

describeWithRedis('RedisTokenBucket', () => {
  const scope = useRedisScope();
  const bucketOn = (connection: Redis, extra: Partial<{ timeoutMs: number }> = {}) =>
    new RedisTokenBucket({ connection, prefix: scope().prefix, ...extra });

  it('grants its capacity at once, then paces at the refill rate', async () => {
    const bucket = bucketOn(scope().redis);
    const request = one(NUMBER, 5, 20);
    expect(await drain(bucket, request)).toBe(5);
    const refused = await bucket.take(request);
    expect(refused.granted).toBe(false);
    expect(refused.degraded).toBe(false);
    expect(refused.waitMs).toBeGreaterThan(0);
    expect(refused.waitMs).toBeLessThanOrEqual(50);
    const times = await paced(bucket, request, 10);
    const started = times[0] as number;
    expect((times.at(-1) as number) - started).toBeGreaterThanOrEqual(9 * 50 - 30);
    expect(busiestWindow(times, 500)).toBeLessThanOrEqual(11);
  });

  it('never holds more than its capacity', async () => {
    const bucket = bucketOn(scope().redis);
    const request = one(NUMBER, 3, 100);
    await drain(bucket, request);
    await sleep(200);
    expect(await drain(bucket, request)).toBe(3);
  });

  it('grants nothing from a two-key take when either key is empty', async () => {
    const bucket = bucketOn(scope().redis);
    const both: TokenRequest = {
      buckets: [
        { key: NUMBER, capacity: 5, refillPerSecond: 1 },
        { key: TENANT, capacity: 2, refillPerSecond: 1 },
      ],
    };
    expect(await drain(bucket, both)).toBe(2);
    expect(await bucket.take(both)).toMatchObject({ granted: false, degraded: false });
    expect(await drain(bucket, one(NUMBER, 5, 1))).toBe(3);
  });

  it('waits for the slowest bucket of a take', async () => {
    const bucket = bucketOn(scope().redis);
    await drain(bucket, one('number:1', 1, 10));
    await drain(bucket, one('number:2', 1, 4));
    const result = await bucket.take({
      buckets: [
        { key: 'number:1', capacity: 1, refillPerSecond: 10 },
        { key: 'number:2', capacity: 1, refillPerSecond: 4 },
      ],
    });
    expect(result.waitMs).toBeGreaterThan(200);
    expect(result.waitMs).toBeLessThanOrEqual(250);
  });

  it('holds a blocked bucket at zero until the block ends', async () => {
    const bucket = bucketOn(scope().redis);
    const request = one(NUMBER, 5, 100);
    await bucket.block(NUMBER, 300);
    const refused = await bucket.take(request);
    expect(refused.granted).toBe(false);
    expect(refused.waitMs).toBeGreaterThan(250);
    expect(refused.waitMs).toBeLessThanOrEqual(311);
    await sleep(refused.waitMs);
    expect((await bucket.take(request)).granted).toBe(true);
    expect((await bucket.take(request)).granted).toBe(false);
  });

  it('shares one bucket between connections', async () => {
    const first = bucketOn(scope().redis);
    const second = bucketOn(scope().connect());
    const request = one(NUMBER, 4, 1);
    expect(await drain(first, request)).toBe(4);
    expect(await second.take(request)).toMatchObject({ granted: false, degraded: false });
    await second.block(NUMBER, 5000);
    expect((await first.take(request)).waitMs).toBeGreaterThan(4900);
  });

  it('keeps its keys under the prefix, with an expiry', async () => {
    const bucket = bucketOn(scope().redis);
    await bucket.take(one(NUMBER, 8, 72));
    await bucket.take(one(TENANT, 5, 45));
    await bucket.block('number:2', 1000);
    const { prefix } = scope();
    expect(await scope().ownKeys()).toEqual(
      [
        `${prefix}:bucket:number:100000000000001`,
        `${prefix}:bucket:number:2`,
        `${prefix}:bucket:tenant:acme`,
      ].sort(),
    );
    const ttl = await scope().redis.pttl(`${prefix}:bucket:number:100000000000001`);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(Math.ceil((8 * 1000) / 72) + 1000);
    expect(await scope().redis.pttl(`${prefix}:bucket:number:2`)).toBeGreaterThan(1000);
  });

  it('keeps two limiters on separate connections within one throughput together', async () => {
    const limiters = [scope().redis, scope().connect()].map((connection) =>
      createRateLimiter({
        bucket: bucketOn(connection),
        rateLimit: { throughput: 100 },
        report: async () => {},
      }),
    );
    const times: number[] = [];
    const started = Date.now();
    const worker = async (limiter: (typeof limiters)[number]): Promise<void> => {
      while (times.length < 300) {
        const result = await limiter.take({ phoneNumberId: '100000000000001' });
        if (result.granted) times.push(Date.now());
        else await sleep(result.waitMs);
      }
    };
    await Promise.all(limiters.flatMap((limiter) => [worker(limiter), worker(limiter)]));
    expect(Date.now() - started).toBeGreaterThanOrEqual(2800);
    // Redis grants at most 100 in any second of its clock. A grant is seen here when its
    // reply arrives, so a window of this clock may also hold the grants that were on their
    // way when it opened: at most one per worker.
    expect(busiestWindow(times.slice(0, 300))).toBeLessThanOrEqual(100 + 4);
  }, 15_000);

  it('fails closed when its connection is closed', async () => {
    const connection = scope().connect();
    const bucket = bucketOn(connection);
    expect(await bucket.take(one(NUMBER, 10, 90))).toMatchObject({ degraded: false });
    await connection.quit();
    const result = await bucket.take(one(NUMBER, 10, 90));
    expect(result).toMatchObject({ granted: true, degraded: true });
  });

  it.each(['reject', 'hang'] as const)(
    'paces at the fallback rate while calls %s, reports once, and answers from Redis again once it recovers',
    async (mode) => {
      const redis = switchable(scope().connect());
      const reports: CampaignErrorEvent[] = [];
      const limiter = createRateLimiter({
        bucket: bucketOn(redis.connection, { timeoutMs: 100 }),
        rateLimit: { throughput: 100 },
        report: async (event) => void reports.push(event),
      });
      const target = { phoneNumberId: '100000000000001' };
      expect(await limiter.take(target)).toMatchObject({ degraded: false });

      redis.set(mode);
      const started = Date.now();
      let granted = 0;
      while (granted < 50) {
        const result = await limiter.take(target);
        expect(result.degraded).toBe(true);
        if (result.granted) granted += 1;
        else await sleep(result.waitMs);
      }
      expect(Date.now() - started).toBeGreaterThanOrEqual(1500);
      expect(reports).toHaveLength(1);

      redis.set('ok');
      await sleep(1100);
      expect(await limiter.take(target)).toMatchObject({ degraded: false });
      expect(reports).toHaveLength(1);
    },
    15_000,
  );

  it('honours the last block it read from Redis while Redis fails', async () => {
    const blocker = bucketOn(scope().redis);
    const redis = switchable(scope().connect());
    const bucket = bucketOn(redis.connection);
    const request = one(NUMBER, 10, 90);
    await blocker.block(NUMBER, 3000);
    expect(await bucket.take(request)).toMatchObject({ granted: false, degraded: false });
    redis.set('reject');
    const result = await bucket.take(request);
    expect(result).toMatchObject({ granted: false, degraded: true });
    expect(result.waitMs).toBeGreaterThan(2500);
  });

  it('opens its own connection from a URL or options, and closes it', async () => {
    const { url, prefix } = scope();
    const { hostname, port } = new URL(url);
    for (const connection of [url, { host: hostname, port: Number(port || 6379) }]) {
      const bucket = new RedisTokenBucket({ connection, prefix });
      expect(await bucket.take(one(NUMBER, 10, 90))).toMatchObject({
        granted: true,
        degraded: false,
      });
      await bucket.close();
      await bucket.close();
      // Closed, it still paces, from the in-process fallback.
      expect(await bucket.take(one(NUMBER, 10, 90))).toMatchObject({ degraded: true });
    }
  });

  it('leaves a connection it was given open when it closes', async () => {
    const connection = scope().connect();
    const bucket = bucketOn(connection);
    expect(await bucket.take(one(NUMBER, 10, 90))).toMatchObject({ degraded: false });
    await bucket.close();
    expect(connection.status).toBe('ready');
    expect(await bucket.take(one(NUMBER, 10, 90))).toMatchObject({ degraded: false });
  });

  it('refuses a connection with a keyPrefix', () => {
    const prefixed = scope().connect({ keyPrefix: 'x:' });
    expect(() => bucketOn(prefixed)).toThrow(RangeError);
  });

  it('loads its scripts again after Redis forgets them', async () => {
    const bucket = bucketOn(scope().redis);
    expect((await bucket.take(one(NUMBER, 2, 1))).granted).toBe(true);
    await scope().redis.script('FLUSH');
    expect(await bucket.take(one(NUMBER, 2, 1))).toEqual({
      granted: true,
      waitMs: 0,
      degraded: false,
    });
    expect((await bucket.take(one(NUMBER, 2, 1))).granted).toBe(false);
  });
});
