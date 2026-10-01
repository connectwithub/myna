/**
 * Where the router records the event keys it has dispatched. The two calls map
 * onto a shared store's `SET key 1 NX EX ttl` and `DEL`, so a Redis or database
 * store is a few lines; only the in-memory {@link MemoryDedupeStore} ships.
 *
 * A store that throws or rejects is handled by `dedupeFailure`: by default the
 * event is treated as new.
 */
export interface DedupeStore {
  /**
   * Record `key` for `ttlSeconds`. Resolves `true` when the key was not already
   * recorded within its time to live (the caller may dispatch the event), and
   * `false` for a duplicate.
   */
  claim(key: string, ttlSeconds: number): Promise<boolean>;
  /** Forget `key`, so it can be claimed again. Used to undo claims when a request is refused. */
  release(key: string): Promise<void>;
}

/** Options of {@link MemoryDedupeStore}. */
export interface MemoryDedupeStoreOptions {
  /**
   * How many keys to keep. Claiming one more evicts the oldest. Default
   * `WEBHOOK_DEFAULTS.memoryStoreMaxEntries`.
   */
  maxEntries?: number | undefined;
  /** The clock, in milliseconds since the epoch. Default `Date.now`. */
  now?: (() => number) | undefined;
}
