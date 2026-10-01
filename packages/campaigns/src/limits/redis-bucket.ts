import type { Redis, RedisOptions } from 'ioredis';
import { notImplemented } from '../internal/not-implemented.js';
import type { TakeResult, TokenBucket, TokenRequest } from '../types.js';

/** Options for {@link RedisTokenBucket}. */
export interface RedisTokenBucketOptions {
  /** An ioredis connection, or the options to open one. */
  readonly connection: Redis | RedisOptions;
  /** Prefix of every key. Default `myna:campaigns`. */
  readonly prefix?: string | undefined;
  /** How long one call may take before the bucket answers from its fallback, in ms. Default 250. */
  readonly timeoutMs?: number | undefined;
  /** The share of each rate the in-process fallback grants while Redis fails, at least 1 per second. Default 0.25. */
  readonly fallbackFraction?: number | undefined;
}

/**
 * A {@link TokenBucket} on Redis, shared by every process: one Lua script per
 * take, timed by Redis `TIME`. When Redis fails or is slow, it answers from an
 * in-process bucket at a fraction of the rate, never unpaced, and marks the
 * answer `degraded`.
 */
export class RedisTokenBucket implements TokenBucket {
  constructor(options: RedisTokenBucketOptions) {
    void options;
  }

  async take(request: TokenRequest): Promise<TakeResult> {
    void request;
    return notImplemented('RedisTokenBucket.take');
  }

  async block(key: string, durationMs: number): Promise<void> {
    void [key, durationMs];
    return notImplemented('RedisTokenBucket.block');
  }
}
