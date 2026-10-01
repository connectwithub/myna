import type { MemoryTokenBucketOptions, TakeResult, TokenBucket, TokenRequest } from '../types.js';

/**
 * A token count below 1 by at most this much still grants, so that floating
 * point never turns an exact refill into a wait of one more millisecond.
 */
const EPSILON = 1e-9;

/** One bucket of a {@link TokenRequest}, checked. */
export interface SizedBucket {
  /** The bucket key. */
  readonly key: string;
  /** The most tokens the bucket holds, at least 1. */
  readonly capacity: number;
  /** Tokens added per second, above 0. */
  readonly refillPerSecond: number;
}

/**
 * The buckets of a request, checked, each key once (the first entry wins).
 *
 * @throws {RangeError} when a key is empty, a capacity is below 1, or a refill
 *   is not above 0, or either is not finite.
 */
export function sizedBuckets(request: TokenRequest): SizedBucket[] {
  const sized = new Map<string, SizedBucket>();
  for (const entry of request.buckets) {
    const { key, capacity, refillPerSecond } = entry;
    if (typeof key !== 'string' || key === '') throw new RangeError('A bucket key is empty');
    if (!Number.isFinite(capacity) || capacity < 1) {
      throw new RangeError(`Bucket ${key}: capacity must be at least 1`);
    }
    if (!Number.isFinite(refillPerSecond) || refillPerSecond <= 0) {
      throw new RangeError(`Bucket ${key}: refillPerSecond must be above 0`);
    }
    if (!sized.has(key)) sized.set(key, { key, capacity, refillPerSecond });
  }
  return [...sized.values()];
}

/**
 * A bucket's state: its tokens as of `at` (epoch ms). While the bucket is
 * blocked, `at` is in the future and the tokens are 0, so nothing refills
 * before the block ends.
 */
interface BucketState {
  tokens: number;
  at: number;
}

/** The bucket's state at `now`, refilled; a bucket never seen is full. */
function levelAt(state: BucketState | undefined, bucket: SizedBucket, now: number): BucketState {
  if (state === undefined) return { tokens: bucket.capacity, at: now };
  if (now <= state.at) return { tokens: Math.min(state.tokens, bucket.capacity), at: state.at };
  const refilled = state.tokens + ((now - state.at) * bucket.refillPerSecond) / 1000;
  return { tokens: Math.min(bucket.capacity, refilled), at: now };
}

/** Milliseconds until the bucket holds a token, 0 when it holds one now. */
function waitFor(level: BucketState, bucket: SizedBucket, now: number): number {
  const blockedMs = Math.max(0, level.at - now);
  if (blockedMs === 0 && level.tokens >= 1 - EPSILON) return 0;
  const refillMs = (Math.max(0, 1 - level.tokens) * 1000) / bucket.refillPerSecond;
  return Math.max(1, Math.ceil(blockedMs + refillMs));
}

/**
 * A {@link TokenBucket} in process memory, exact under an injected clock. For
 * tests and single-process use; several processes each pacing alone would send
 * several times the number's throughput.
 *
 * A bucket seen for the first time is full. It refills continuously at
 * `refillPerSecond` up to `capacity`, both taken from each request, so one
 * instance serves buckets of any size. A take is all or none across its
 * buckets, and when it is refused, `waitMs` is how long until every bucket
 * could grant. {@link MemoryTokenBucket.block} holds a bucket at zero until the
 * block ends; it refills from there.
 *
 * ```ts
 * const bucket = new MemoryTokenBucket();
 * const result = await bucket.take({
 *   buckets: [{ key: 'number:100000000000001', capacity: 8, refillPerSecond: 72 }],
 * });
 * ```
 */
export class MemoryTokenBucket implements TokenBucket {
  readonly #now: () => number;
  readonly #buckets = new Map<string, BucketState>();

  constructor(options: MemoryTokenBucketOptions = {}) {
    this.#now = options.now ?? Date.now;
  }

  /**
   * Take one token from every bucket in the request, or none.
   *
   * @throws {RangeError} when a bucket in the request is not valid.
   */
  async take(request: TokenRequest): Promise<TakeResult> {
    const buckets = sizedBuckets(request);
    const now = this.#now();
    const levels = buckets.map((bucket) => levelAt(this.#buckets.get(bucket.key), bucket, now));
    const waitMs = buckets.reduce(
      (wait, bucket, i) => Math.max(wait, waitFor(levels[i] as BucketState, bucket, now)),
      0,
    );
    if (waitMs > 0) return { granted: false, waitMs, degraded: false };
    buckets.forEach((bucket, i) => {
      const level = levels[i] as BucketState;
      this.#buckets.set(bucket.key, { tokens: Math.max(0, level.tokens - 1), at: level.at });
    });
    return { granted: true, waitMs: 0, degraded: false };
  }

  /**
   * Hold the bucket at zero for `durationMs` from now; a longer block already
   * in place stays. A duration of 0 or less does nothing.
   *
   * @throws {RangeError} when `durationMs` is not a number.
   */
  async block(key: string, durationMs: number): Promise<void> {
    if (Number.isNaN(durationMs)) throw new RangeError('durationMs must be a number');
    if (!(durationMs > 0)) return;
    const until = this.#now() + Math.min(durationMs, Number.MAX_SAFE_INTEGER);
    const at = Math.max(until, this.#buckets.get(key)?.at ?? until);
    this.#buckets.set(key, { tokens: 0, at });
  }
}
