/** Length of the send window, in milliseconds. */
export const SEND_WINDOW_MS = 60_000;

/** What {@link SendWindow.take} decided. */
export type SendWindowDecision =
  | {
      /** The send may go ahead; it now counts against the window. */
      readonly ok: true;
    }
  | {
      /** The window is full; nothing was counted. */
      readonly ok: false;
      /** When the oldest send in the window leaves it, in milliseconds from now. */
      readonly retryAfterMs: number;
    };

/**
 * At most `limit` sends in any sliding 60-second window, for the whole server.
 * A guard against a runaway loop of calls, not a model of Meta's own limits.
 */
export class SendWindow {
  readonly #limit: number;
  readonly #now: () => number;
  readonly #stamps: number[] = [];

  /**
   * @param limit Sends allowed per window.
   * @param now The clock, in milliseconds. Defaults to `Date.now()`, read at each call.
   */
  constructor(limit: number, now: () => number = () => Date.now()) {
    this.#limit = limit;
    this.#now = now;
  }

  /** Count one send if the window has room for it. */
  take(): SendWindowDecision {
    const now = this.#now();
    while (this.#stamps.length > 0 && (this.#stamps[0] ?? now) <= now - SEND_WINDOW_MS) {
      this.#stamps.shift();
    }
    if (this.#stamps.length >= this.#limit) {
      const oldest = this.#stamps[0] ?? now;
      return { ok: false, retryAfterMs: Math.max(1, oldest + SEND_WINDOW_MS - now) };
    }
    this.#stamps.push(now);
    return { ok: true };
  }

  /** Sends counted in the window as it stood at the last {@link SendWindow.take}. */
  get used(): number {
    return this.#stamps.length;
  }
}

/** Gives back a slot taken from a {@link ConcurrencyGate}. Calling it again does nothing. */
export type Release = () => void;

/**
 * At most `limit` holders at once; the rest wait in arrival order. Waiting can
 * be abandoned with an `AbortSignal`.
 */
export class ConcurrencyGate {
  readonly #limit: number;
  #active = 0;
  readonly #queue: Array<() => void> = [];

  /** @param limit Holders allowed at once. */
  constructor(limit: number) {
    this.#limit = limit;
  }

  /**
   * Wait for a slot. Resolves with the function that releases it.
   *
   * @throws the signal's reason when it aborts before a slot is free.
   */
  acquire(signal?: AbortSignal): Promise<Release> {
    if (signal?.aborted) return Promise.reject(abortReason(signal));
    if (this.#active < this.#limit) {
      this.#active += 1;
      return Promise.resolve(this.#releaser());
    }
    return new Promise<Release>((resolve, reject) => {
      const grant = () => {
        signal?.removeEventListener('abort', onAbort);
        this.#active += 1;
        resolve(this.#releaser());
      };
      const onAbort = () => {
        const index = this.#queue.indexOf(grant);
        if (index >= 0) this.#queue.splice(index, 1);
        reject(abortReason(signal));
      };
      this.#queue.push(grant);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  /** Slots held now. */
  get active(): number {
    return this.#active;
  }

  /** Callers waiting for a slot. */
  get waiting(): number {
    return this.#queue.length;
  }

  #releaser(): Release {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#active -= 1;
      this.#queue.shift()?.();
    };
  }
}

/** Thrown by {@link Deadline.promise} when the time is up. */
export class DeadlineExceeded extends Error {
  /** The time that ran out, in milliseconds. */
  readonly timeoutMs: number;

  /** @param timeoutMs The time that ran out, in milliseconds. */
  constructor(timeoutMs: number) {
    super(`Did not finish within ${timeoutMs} ms`);
    this.name = 'DeadlineExceeded';
    this.timeoutMs = timeoutMs;
  }
}

/**
 * One timer for one call: a promise that rejects with {@link DeadlineExceeded}
 * when the time is up, and a signal that aborts at the same moment.
 */
export class Deadline {
  /** How long the call may take, in milliseconds. */
  readonly timeoutMs: number;
  readonly #controller = new AbortController();
  readonly #timer: ReturnType<typeof setTimeout>;
  readonly #promise: Promise<never>;

  /** @param timeoutMs How long the call may take, in milliseconds. */
  constructor(timeoutMs: number) {
    this.timeoutMs = timeoutMs;
    let fail: (error: DeadlineExceeded) => void = () => {};
    this.#promise = new Promise<never>((_, reject) => {
      fail = reject;
    });
    // A deadline nobody races must not surface as an unhandled rejection.
    this.#promise.catch(() => {});
    this.#timer = setTimeout(() => {
      const error = new DeadlineExceeded(timeoutMs);
      this.#controller.abort(error);
      fail(error);
    }, timeoutMs);
  }

  /** Rejects with {@link DeadlineExceeded} when the time is up; never resolves. */
  get promise(): Promise<never> {
    return this.#promise;
  }

  /** Aborts when the time is up. */
  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  /** True once the time is up. */
  get expired(): boolean {
    return this.#controller.signal.aborted;
  }

  /** Stop the timer; the deadline never fires after this. */
  cancel(): void {
    clearTimeout(this.#timer);
  }

  /** `work`, or {@link DeadlineExceeded} if the deadline comes first. `work` is not stopped. */
  race<T>(work: Promise<T>): Promise<T> {
    return Promise.race([work, this.#promise]);
  }
}

function abortReason(signal: AbortSignal | undefined): unknown {
  return signal?.reason ?? new Error('Aborted');
}
