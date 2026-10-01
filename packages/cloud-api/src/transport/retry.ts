/** How {@link GraphTransport} retries a failed call that is safe to repeat. */
export interface RetryPolicy {
  /** Total attempts including the first. `1` disables retries. Default 3. */
  maxAttempts: number;
  /** Upper bound of the first backoff window, in ms. Default 500. */
  baseDelayMs: number;
  /** Cap for any single wait, including `Retry-After`. Default 30 000. */
  maxDelayMs: number;
}

/** Three attempts, the first backoff window up to 500 ms, no wait over 30 s. */
export const DEFAULT_RETRY_POLICY: Readonly<RetryPolicy> = {
  maxAttempts: 3,
  baseDelayMs: 500,
  maxDelayMs: 30_000,
};

/**
 * Exponential backoff with full jitter: a uniform wait in
 * `[0, min(maxDelayMs, baseDelayMs * 2^(attempt-1))]`. Jitter keeps many clients
 * that hit the same rate limit from retrying in lockstep.
 *
 * @param attempt the attempt that just failed, starting at 1
 */
export function backoffDelay(
  attempt: number,
  policy: RetryPolicy,
  random: () => number = Math.random,
): number {
  const ceiling = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** (attempt - 1));
  return Math.floor(random() * ceiling);
}

/** Parse a `Retry-After` header (seconds or HTTP date) into ms from `now`. */
export function parseRetryAfter(
  value: string | null,
  now: number = Date.now(),
): number | undefined {
  if (value === null || value.trim() === '') return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  if (Number.isNaN(date)) return undefined;
  return Math.max(0, date - now);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
