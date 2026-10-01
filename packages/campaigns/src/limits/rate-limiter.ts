import { MynaError } from '@mynakit/cloud-api';
import { DEFAULT_RUNNER_OPTIONS } from '../defaults.js';
import { numberBucketKey, tenantBucketKey } from '../ids.js';
import type { RateLimiter, RateLimiterFactory } from '../internal/contracts.js';
import type { TokenRequest } from '../types.js';

/** The size of a bucket for a throughput. */
export interface BucketSize {
  /** The most tokens the bucket holds. */
  readonly capacity: number;
  /** Tokens added per second. */
  readonly refillPerSecond: number;
}

/**
 * The bucket for a throughput of `t` messages per second: capacity
 * `ceil(t / 10)` and a refill of `t − capacity` per second, so no one-second
 * window carries more than `t` sends. An 80 per second number gets capacity 8
 * and a refill of 72 per second. Below 2 per second the refill is `t` itself
 * (capacity 1), so the first second may carry one send more.
 *
 * @throws {RangeError} when `throughput` is not a number above 0.
 */
export function bucketSize(throughput: number): BucketSize {
  if (typeof throughput !== 'number' || !Number.isFinite(throughput) || throughput <= 0) {
    throw new RangeError(`Throughput must be a number above 0, got ${String(throughput)}`);
  }
  const capacity = Math.max(1, Math.ceil(throughput / 10));
  const refill = throughput - capacity;
  return { capacity, refillPerSecond: refill > 0 ? refill : throughput };
}

/**
 * A {@link RateLimiter} on the runner's bucket. Each send takes one token from
 * the phone number's bucket (`number:{phoneNumberId}`, sized by
 * `rateLimit.throughput`, default 80) and, when the campaign has a tenant and
 * `rateLimit.tenantThroughput` is set, from the tenant's (`tenant:{tenantId}`),
 * all or none. A 130429 blocks the number's bucket. The first degraded answer
 * after a healthy one (the shared bucket fell back to its in-process pacing) is
 * reported to `onError`; the next ones in the same outage are not. `degraded`
 * tells whether the last answer was degraded, for progress events.
 */
export const createRateLimiter: RateLimiterFactory = (deps): RateLimiter => {
  const { bucket, rateLimit, report } = deps;
  let degraded = false;

  const throughputOf = (
    value: number | ((id: string) => number) | undefined,
    id: string,
    fallback: number,
  ): number => (typeof value === 'function' ? value(id) : (value ?? fallback));

  return {
    async take(target) {
      const buckets: Array<TokenRequest['buckets'][number]> = [
        {
          key: numberBucketKey(target.phoneNumberId),
          ...bucketSize(
            throughputOf(
              rateLimit.throughput,
              target.phoneNumberId,
              DEFAULT_RUNNER_OPTIONS.throughput,
            ),
          ),
        },
      ];
      const { tenantId } = target;
      if (tenantId !== undefined && rateLimit.tenantThroughput !== undefined) {
        buckets.push({
          key: tenantBucketKey(tenantId),
          ...bucketSize(throughputOf(rateLimit.tenantThroughput, tenantId, 0)),
        });
      }
      const result = await bucket.take({ buckets });
      if (!result.degraded) {
        degraded = false;
      } else if (!degraded) {
        degraded = true;
        await report({
          source: 'bucket',
          error: new MynaError(
            'The shared token bucket failed; sends are paced by an in-process fallback at a reduced rate',
            { retryable: true },
          ),
        });
      }
      return result;
    },
    async block(phoneNumberId, durationMs) {
      await bucket.block(numberBucketKey(phoneNumberId), durationMs);
    },
    get degraded() {
      return degraded;
    },
  };
};
