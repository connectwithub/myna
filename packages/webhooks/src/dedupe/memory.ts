import type { DedupeStore, MemoryDedupeStoreOptions } from './store.js';

/**
 * A {@link DedupeStore} in this process's memory: constant work per claim,
 * oldest-first eviction at `maxEntries`, and lazy expiry. It does not share keys
 * between processes; give several instances a shared store instead.
 */
export class MemoryDedupeStore implements DedupeStore {
  constructor(_options: MemoryDedupeStoreOptions = {}) {
    throw new Error('not implemented');
  }

  /** Record `key` for `ttlSeconds`; `true` unless it is already recorded and unexpired. */
  claim(_key: string, _ttlSeconds: number): Promise<boolean> {
    throw new Error('not implemented');
  }

  /** Forget `key`. */
  release(_key: string): Promise<void> {
    throw new Error('not implemented');
  }
}
