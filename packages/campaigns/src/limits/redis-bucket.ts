import { createHash } from 'node:crypto';
import { Redis, type RedisOptions } from 'ioredis';
import { DEFAULT_KEY_PREFIX, type RedisKeys, redisKeys } from '../ids.js';
import type { TakeResult, TokenBucket, TokenRequest } from '../types.js';
import { MemoryTokenBucket, type SizedBucket, sizedBuckets } from './memory-bucket.js';

/** Options for {@link RedisTokenBucket}. */
export interface RedisTokenBucketOptions {
  /**
   * An ioredis connection, the options to open one, or a Redis URL. One
   * connection can serve the store, the bucket and the queue. A connection the
   * bucket opens is closed by {@link RedisTokenBucket.close}; one passed in is
   * left to its owner. Its `keyPrefix` must be unset: use `prefix`.
   */
  readonly connection: Redis | RedisOptions | string;
  /** Prefix of every key. Default `myna:campaigns`. */
  readonly prefix?: string | undefined;
  /** How long one call may take before the bucket answers from its fallback, in ms. Default 250. */
  readonly timeoutMs?: number | undefined;
  /** The share of each rate the in-process fallback grants while Redis fails, at least 1 per second. Default 0.25. */
  readonly fallbackFraction?: number | undefined;
}

/** Defaults of {@link RedisTokenBucketOptions}, and how often a failed Redis is tried again. */
export const REDIS_BUCKET_DEFAULTS = {
  /** How long one call may take, in ms. */
  timeoutMs: 250,
  /** The share of each rate the fallback grants. */
  fallbackFraction: 0.25,
  /** After a failure, calls go to the fallback for this long before Redis is tried again, in ms. */
  retryAfterFailureMs: 1000,
  /** A blocked bucket's key lives this long after the block ends, in ms, so it refills from zero. */
  blockTailMs: 60_000,
} as const;

/**
 * One take, all or none. Time comes from Redis `TIME`, in ms with microsecond
 * precision. Each bucket is a hash: `tokens` as of `at`. A blocked bucket has
 * `at` in the future and 0 tokens, so it refills only once the block ends.
 *
 * KEYS: the buckets. ARGV: capacity and refill per second of each, in order.
 * Reply: granted (1 or 0), the wait in ms until every bucket could grant, then
 * per bucket the ms left of its block (0 when not blocked).
 */
const TAKE_SCRIPT = `
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + tonumber(time[2]) / 1000
local reply = {0, 0}
local levels = {}
local since = {}
local wait = 0
for i = 1, #KEYS do
  local capacity = tonumber(ARGV[2 * i - 1])
  local rate = tonumber(ARGV[2 * i])
  local state = redis.call('HMGET', KEYS[i], 'tokens', 'at')
  local tokens = tonumber(state[1])
  local at = tonumber(state[2])
  if tokens == nil or at == nil then
    tokens = capacity
    at = now
  elseif now > at then
    tokens = math.min(capacity, tokens + (now - at) * rate / 1000)
    at = now
  else
    tokens = math.min(capacity, tokens)
  end
  levels[i] = tokens
  since[i] = at
  local blocked = math.max(0, at - now)
  reply[i + 2] = math.ceil(blocked)
  if blocked > 0 or tokens < 1 - 1e-9 then
    local needed = blocked + math.max(0, 1 - tokens) * 1000 / rate
    if needed > wait then wait = needed end
  end
end
if wait > 0 then
  reply[2] = math.max(1, math.ceil(wait))
  return reply
end
for i = 1, #KEYS do
  local capacity = tonumber(ARGV[2 * i - 1])
  local rate = tonumber(ARGV[2 * i])
  local left = math.max(0, levels[i] - 1)
  redis.call('HSET', KEYS[i], 'tokens', string.format('%.17g', left), 'at', string.format('%.17g', since[i]))
  redis.call('PEXPIRE', KEYS[i], math.ceil(math.max(0, since[i] - now) + capacity * 1000 / rate) + 1000)
end
reply[1] = 1
return reply
`;

/**
 * Block one bucket: 0 tokens until now + the duration, or until a later block
 * already in place ends.
 *
 * KEYS[1]: the bucket. ARGV[1]: the duration in ms. ARGV[2]: how long the key
 * lives after the block ends, in ms.
 */
const BLOCK_SCRIPT = `
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + tonumber(time[2]) / 1000
local untilAt = now + tonumber(ARGV[1])
local at = tonumber(redis.call('HGET', KEYS[1], 'at'))
if at ~= nil and at > untilAt then untilAt = at end
redis.call('HSET', KEYS[1], 'tokens', '0', 'at', string.format('%.17g', untilAt))
redis.call('PEXPIRE', KEYS[1], math.ceil(untilAt - now) + tonumber(ARGV[2]))
return 1
`;

interface Script {
  readonly source: string;
  readonly sha: string;
}

function script(source: string): Script {
  return { source, sha: createHash('sha1').update(source).digest('hex') };
}

const TAKE = script(TAKE_SCRIPT);
const BLOCK = script(BLOCK_SCRIPT);

/**
 * A {@link TokenBucket} on Redis, shared by every process: one Lua script per
 * take, timed by Redis `TIME`, never by a process clock. Buckets are sized by
 * each request, refill continuously, and are taken from all or none. Keys are
 * `{prefix}:bucket:{bucketKey}` and expire once a bucket would be full again.
 *
 * It fails closed. When a call fails or takes longer than `timeoutMs`, the
 * bucket answers from an in-process {@link MemoryTokenBucket} for the same keys,
 * at `fallbackFraction` of each rate (at least 1 token per second), honouring
 * the last block it knows of, and marks the answer `degraded`. It never grants
 * unpaced. Redis is tried again a second after a failure; once it answers, the
 * bucket answers from Redis again.
 *
 * Pass your own ioredis connection to share it with the store and the queue
 * and to control its lifetime, or options or a URL for a connection of the
 * bucket's own, which {@link RedisTokenBucket.close} closes.
 *
 * ```ts
 * const bucket = new RedisTokenBucket({ connection: redis });
 * ```
 */
export class RedisTokenBucket implements TokenBucket {
  readonly #redis: Redis;
  readonly #ownsConnection: boolean;
  readonly #keys: RedisKeys;
  readonly #timeoutMs: number;
  readonly #fraction: number;
  readonly #fallback = new MemoryTokenBucket();
  #healthy = true;
  #probing = false;
  #retryAt = 0;

  /**
   * @throws {RangeError} when `timeoutMs` is not above 0, `fallbackFraction`
   *   is not above 0 and at most 1, the prefix is not valid, or the connection
   *   has a `keyPrefix`.
   */
  constructor(options: RedisTokenBucketOptions) {
    const timeoutMs = options.timeoutMs ?? REDIS_BUCKET_DEFAULTS.timeoutMs;
    const fraction = options.fallbackFraction ?? REDIS_BUCKET_DEFAULTS.fallbackFraction;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new RangeError('timeoutMs must be above 0');
    }
    if (!Number.isFinite(fraction) || fraction <= 0 || fraction > 1) {
      throw new RangeError('fallbackFraction must be above 0 and at most 1');
    }
    this.#keys = redisKeys(options.prefix ?? DEFAULT_KEY_PREFIX);
    this.#timeoutMs = timeoutMs;
    this.#fraction = fraction;
    const { redis, owned } = open(options.connection);
    this.#redis = redis;
    this.#ownsConnection = owned;
  }

  /**
   * Take one token from every bucket in the request, or none, in one script.
   * When Redis fails, the answer comes from the in-process fallback with
   * `degraded: true`.
   *
   * @throws {RangeError} when a bucket in the request is not valid, or its key
   *   is not a `number:` or `tenant:` bucket key.
   */
  async take(request: TokenRequest): Promise<TakeResult> {
    const buckets = sizedBuckets(request);
    if (buckets.length === 0) return { granted: true, waitMs: 0, degraded: false };
    const keys = buckets.map((bucket) => this.#keys.bucket(bucket.key));
    if (this.#mayCallRedis()) {
      const args = buckets.flatMap((bucket) => [
        String(bucket.capacity),
        String(bucket.refillPerSecond),
      ]);
      try {
        const reply = await this.#call(TAKE, keys, args);
        const result = await this.#takeReply(reply, buckets);
        this.#succeeded();
        return result;
      } catch {
        this.#failed();
      }
    }
    const answer = await this.#fallback.take({ buckets: buckets.map((b) => this.#reduced(b)) });
    return { ...answer, degraded: true };
  }

  /**
   * Hold the bucket at zero for `durationMs`, in Redis and in the fallback. It
   * does not throw when Redis fails: the block then holds in this process only.
   * A duration of 0 or less does nothing.
   *
   * @throws {RangeError} when the key is not a `number:` or `tenant:` bucket
   *   key, or `durationMs` is not a number.
   */
  async block(key: string, durationMs: number): Promise<void> {
    const redisKey = this.#keys.bucket(key);
    if (Number.isNaN(durationMs)) throw new RangeError('durationMs must be a number');
    if (!(durationMs > 0)) return;
    const duration = Math.ceil(Math.min(durationMs, Number.MAX_SAFE_INTEGER));
    await this.#fallback.block(key, duration);
    if (!this.#mayCallRedis()) return;
    try {
      await this.#call(
        BLOCK,
        [redisKey],
        [String(duration), String(REDIS_BUCKET_DEFAULTS.blockTailMs)],
      );
      this.#succeeded();
    } catch {
      this.#failed();
    }
  }

  /**
   * Close the connection, if the bucket opened it from options or a URL. A
   * connection passed in is left open for its owner. Takes after this answer
   * from the in-process fallback, `degraded`.
   */
  async close(): Promise<void> {
    if (!this.#ownsConnection || this.#redis.status === 'end') return;
    try {
      await this.#redis.quit();
    } catch {
      this.#redis.disconnect();
    }
  }

  /** Read the take script's reply, and carry the blocks it reports over to the fallback. */
  async #takeReply(reply: unknown, buckets: ReadonlyArray<SizedBucket>): Promise<TakeResult> {
    if (!Array.isArray(reply) || reply.length !== buckets.length + 2) {
      throw new Error('Unexpected reply from the token bucket script');
    }
    const numbers = reply.map(Number);
    if (numbers.some((n) => !Number.isFinite(n))) {
      throw new Error('Unexpected reply from the token bucket script');
    }
    for (const [i, bucket] of buckets.entries()) {
      const blockedMs = numbers[i + 2] ?? 0;
      if (blockedMs > 0) await this.#fallback.block(bucket.key, blockedMs);
    }
    const granted = numbers[0] === 1;
    return { granted, waitMs: granted ? 0 : Math.max(1, numbers[1] ?? 1), degraded: false };
  }

  /** The fallback's size for a bucket: the fraction of its capacity and refill, at least 1 of each. */
  #reduced(bucket: SizedBucket): SizedBucket {
    return {
      key: bucket.key,
      capacity: Math.max(1, Math.floor(bucket.capacity * this.#fraction)),
      refillPerSecond: Math.max(1, bucket.refillPerSecond * this.#fraction),
    };
  }

  /** Whether to try Redis: always while it is healthy; after a failure, one call at a time once the wait is over. */
  #mayCallRedis(): boolean {
    if (this.#healthy) return true;
    if (this.#probing || Date.now() < this.#retryAt) return false;
    this.#probing = true;
    return true;
  }

  #succeeded(): void {
    this.#healthy = true;
    this.#probing = false;
  }

  #failed(): void {
    this.#healthy = false;
    this.#probing = false;
    this.#retryAt = Date.now() + REDIS_BUCKET_DEFAULTS.retryAfterFailureMs;
  }

  /** Run a script by its hash, loading it on `NOSCRIPT`, within the call deadline. */
  async #call(
    target: Script,
    keys: ReadonlyArray<string>,
    args: ReadonlyArray<string>,
  ): Promise<unknown> {
    const run = async (): Promise<unknown> => {
      try {
        return await this.#redis.evalsha(target.sha, keys.length, ...keys, ...args);
      } catch (error) {
        if (!(error instanceof Error) || !error.message.startsWith('NOSCRIPT')) throw error;
        return await this.#redis.eval(target.source, keys.length, ...keys, ...args);
      }
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`The token bucket did not answer within ${this.#timeoutMs} ms`)),
        this.#timeoutMs,
      );
    });
    try {
      return await Promise.race([run(), deadline]);
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Take the connection given, or open one from options or a URL. */
function open(connection: Redis | RedisOptions | string): { redis: Redis; owned: boolean } {
  if (typeof connection !== 'string' && isConnection(connection)) {
    if (connection.options?.keyPrefix) throw keyPrefixError();
    return { redis: connection, owned: false };
  }
  if (typeof connection !== 'string' && connection.keyPrefix) throw keyPrefixError();
  const redis = typeof connection === 'string' ? new Redis(connection) : new Redis(connection);
  // Failures reach the bucket through the calls that hit them, and it falls back.
  redis.on('error', () => {});
  return { redis, owned: true };
}

/** True for an ioredis connection (or anything that runs scripts like one), false for options. */
function isConnection(value: Redis | RedisOptions): value is Redis {
  return typeof (value as { evalsha?: unknown }).evalsha === 'function';
}

function keyPrefixError(): RangeError {
  return new RangeError('The connection has a keyPrefix; give the bucket a prefix instead');
}
