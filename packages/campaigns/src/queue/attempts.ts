/**
 * Attempt counting, the same on every queue.
 *
 * BullMQ's `attemptsMade` counts finished attempts that failed: it is 0 while
 * the first attempt runs, goes up by one each time the processor throws and the
 * job is retried, and does not move when a job is delayed with `DelayedError`
 * or delivered again after a stall. Campaign jobs use the same meaning, so
 * "is this the last attempt?" is `attemptsMade + 1 >= attempts`.
 */

/** A job's attempt counts: failed attempts so far, and attempts in all. */
export interface AttemptCounts {
  /** Finished attempts that failed. */
  readonly attemptsMade: number;
  /** Attempts in all, including the first. */
  readonly attempts: number;
}

/**
 * Read attempt counts from a queue's job, whose fields may be missing or odd:
 * a missing, negative or fractional `attemptsMade` reads as 0 (or its whole
 * part), and `attempts` reads as at least 1.
 */
export function normaliseAttempts(raw: {
  readonly attemptsMade?: number | undefined;
  readonly attempts?: number | undefined;
}): AttemptCounts {
  const made = raw.attemptsMade;
  const total = raw.attempts;
  return {
    attemptsMade: made !== undefined && Number.isFinite(made) && made > 0 ? Math.floor(made) : 0,
    attempts: total !== undefined && Number.isFinite(total) && total >= 1 ? Math.floor(total) : 1,
  };
}

/** True when the running attempt is the job's last: `attemptsMade + 1 >= attempts`. */
export function isFinalAttempt(job: AttemptCounts): boolean {
  return job.attemptsMade + 1 >= job.attempts;
}

/** The first wait after a handler throws, in ms. */
export const THROWN_RETRY_BASE_MS = 1000;

/** The longest wait after a handler throws, in ms. */
export const THROWN_RETRY_MAX_MS = 60_000;

/**
 * How long a job waits after its handler threw, before the next attempt:
 * 1 s after the first failed attempt, doubling, at most 60 s. Results of kind
 * `retry` carry their own delay; this is for errors.
 *
 * @param attemptsMade Failed attempts including the one that just threw, from 1.
 */
export function thrownRetryDelayMs(attemptsMade: number): number {
  const exponent = Math.max(0, Math.floor(attemptsMade) - 1);
  return Math.min(THROWN_RETRY_MAX_MS, THROWN_RETRY_BASE_MS * 2 ** Math.min(exponent, 16));
}
