import { MynaError } from '@mynakit/cloud-api';
import { WEBHOOK_DEFAULTS } from '../defaults.js';
import type { DedupeStore, MemoryDedupeStoreOptions } from './store.js';

/**
 * A {@link DedupeStore} in this process's memory: constant work per claim,
 * oldest-first eviction at `maxEntries`, and lazy expiry. It does not share keys
 * between processes; give several instances a shared store instead.
 */
export class MemoryDedupeStore implements DedupeStore {
  /** Each key and when it expires, in milliseconds; a `Map` keeps them oldest first. */
  readonly #expiries = new Map<string, number>();
  readonly #maxEntries: number;
  readonly #now: () => number;

  constructor(options: MemoryDedupeStoreOptions = {}) {
    const maxEntries = options.maxEntries ?? WEBHOOK_DEFAULTS.memoryStoreMaxEntries;
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
      throw new MynaError('MemoryDedupeStore: maxEntries must be a positive integer', {
        retryable: false,
      });
    }
    this.#maxEntries = maxEntries;
    this.#now = options.now ?? Date.now;
  }

  /** Record `key` for `ttlSeconds`; `true` unless it is already recorded and unexpired. */
  claim(key: string, ttlSeconds: number): Promise<boolean> {
    if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) {
      return Promise.reject(
        new MynaError('MemoryDedupeStore: ttlSeconds must be a positive number', {
          retryable: false,
        }),
      );
    }
    const now = this.#now();
    const expiresAt = this.#expiries.get(key);
    if (expiresAt !== undefined && expiresAt > now) return Promise.resolve(false);
    // An expired key is claimed afresh, so it moves to the young end.
    this.#expiries.delete(key);
    this.#dropExpiredOldest(now);
    while (this.#expiries.size >= this.#maxEntries) this.#dropOldest();
    this.#expiries.set(key, now + ttlSeconds * 1000);
    return Promise.resolve(true);
  }

  /** Forget `key`. */
  release(key: string): Promise<void> {
    this.#expiries.delete(key);
    return Promise.resolve();
  }

  /**
   * Drop expired keys from the old end. With one TTL for every key, which is how
   * the router claims, this removes every expired key; it stops at the first
   * live one, so the work is constant per claim on average.
   */
  #dropExpiredOldest(now: number): void {
    for (const [key, expiresAt] of this.#expiries) {
      if (expiresAt > now) return;
      this.#expiries.delete(key);
    }
  }

  #dropOldest(): void {
    for (const key of this.#expiries.keys()) {
      this.#expiries.delete(key);
      return;
    }
  }
}
