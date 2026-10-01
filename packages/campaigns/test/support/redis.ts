/**
 * Redis for tests. Tests that need Redis run only when `MYNA_REDIS_URL` is set,
 * and are reported as skipped otherwise. Each test gets its own random key
 * prefix and queue name, and cleans up by deleting the keys under them, never
 * anything else in the database.
 */
import { randomBytes } from 'node:crypto';
import { Redis, type RedisOptions } from 'ioredis';
import { afterEach, beforeEach, describe } from 'vitest';

/** The Redis to test against, from `MYNA_REDIS_URL`, or `undefined` to skip Redis tests. */
export const redisUrl: string | undefined = process.env.MYNA_REDIS_URL?.trim() || undefined;

/** Whether Redis tests run: only when a Redis URL is set. */
export function redisTestsRun(url: string | undefined): boolean {
  return url !== undefined && url !== '';
}

/** `describe` when a Redis URL is set, `describe.skip` otherwise. */
export function describeIfRedis(url: string | undefined = redisUrl): typeof describe {
  return redisTestsRun(url) ? describe : (describe.skip as typeof describe);
}

/** `describe` for tests that need Redis: they skip without `MYNA_REDIS_URL`. */
export const describeWithRedis: typeof describe = describeIfRedis();

/** A random key prefix and queue name, unique to one test. */
export function testNames(): { readonly prefix: string; readonly queueName: string } {
  const id = randomBytes(6).toString('hex');
  return { prefix: `myna-test:${id}`, queueName: `myna-test-${id}` };
}

/** One test's corner of Redis. */
export interface RedisScope {
  /** The Redis URL. */
  readonly url: string;
  /** A connection for the test, with `maxRetriesPerRequest: null` as BullMQ workers need. */
  readonly redis: Redis;
  /** The test's key prefix, for stores and buckets. */
  readonly prefix: string;
  /** The test's BullMQ queue name. */
  readonly queueName: string;
  /** Another connection, closed by `cleanup()`. */
  connect(options?: RedisOptions): Redis;
  /** Every key under the test's prefix or queue name. */
  ownKeys(): Promise<string[]>;
  /** Delete the test's keys and close its connections. */
  cleanup(): Promise<void>;
}

/**
 * Patterns of the keys a scope owns: everything under its prefix (a BullMQ
 * queue given the prefix as its own lands there too), and BullMQ's keys for its
 * queue name under BullMQ's default prefix.
 */
export function ownKeyPatterns(names: { prefix: string; queueName: string }): string[] {
  return [`${names.prefix}:*`, `bull:${names.queueName}:*`];
}

/** Open a scope on `url`. */
export async function openRedisScope(url: string): Promise<RedisScope> {
  const names = testNames();
  const connections: Redis[] = [];
  const connect = (options: RedisOptions = {}): Redis => {
    const connection = new Redis(url, { maxRetriesPerRequest: null, ...options });
    connections.push(connection);
    return connection;
  };
  const redis = connect();
  await redis.ping();

  const ownKeys = async (): Promise<string[]> => {
    const keys = new Set<string>();
    for (const match of ownKeyPatterns(names)) {
      let cursor = '0';
      do {
        const [next, found] = await redis.scan(cursor, 'MATCH', match, 'COUNT', 500);
        for (const key of found) keys.add(key);
        cursor = next;
      } while (cursor !== '0');
    }
    return [...keys].sort();
  };

  return {
    url,
    redis,
    ...names,
    connect,
    ownKeys,
    async cleanup() {
      const keys = await ownKeys();
      for (let i = 0; i < keys.length; i += 500) await redis.del(...keys.slice(i, i + 500));
      await Promise.allSettled(connections.map((c) => c.quit()));
    },
  };
}

/**
 * Give each test in the enclosing `describe` its own scope, cleaned up after
 * it. Call inside a {@link describeWithRedis} block; read the scope in a test.
 */
export function useRedisScope(url: string | undefined = redisUrl): () => RedisScope {
  let scope: RedisScope | undefined;
  beforeEach(async () => {
    if (!url) throw new Error('MYNA_REDIS_URL is not set');
    scope = await openRedisScope(url);
  });
  afterEach(async () => {
    await scope?.cleanup();
    scope = undefined;
  });
  return () => {
    if (!scope) throw new Error('No Redis scope outside a test');
    return scope;
  };
}
