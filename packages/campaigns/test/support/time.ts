/** Clocks and waits for tests. */

/** A clock that moves only when told to. Pass `clock.now` wherever a `now` option is taken. */
export interface ManualClock {
  /** The current time, in epoch ms. */
  readonly now: () => number;
  /** Move forward by `ms` and return the new time. */
  advance(ms: number): number;
  /** Jump to `ms`. */
  set(ms: number): void;
}

/** A manual clock starting at `start` (default 2026-10-01T00:00:00Z). */
export function manualClock(start: number = Date.UTC(2026, 9, 1)): ManualClock {
  let current = start;
  return {
    now: () => current,
    advance(ms) {
      if (!(ms >= 0)) throw new RangeError('A clock only moves forward');
      current += ms;
      return current;
    },
    set(ms) {
      current = ms;
    },
  };
}

/** Wait `ms` of real time. */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Poll `probe` until it returns something truthy, and return that. Fails after
 * `timeoutMs` (default 5 000) with `message`.
 */
export async function waitFor<T>(
  probe: () => T | Promise<T>,
  options: { timeoutMs?: number; intervalMs?: number; message?: string } = {},
): Promise<NonNullable<T>> {
  const { timeoutMs = 5000, intervalMs = 10, message = 'condition' } = options;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value as NonNullable<T>;
    if (Date.now() >= deadline)
      throw new Error(`Timed out after ${timeoutMs} ms waiting for ${message}`);
    await sleep(intervalMs);
  }
}
