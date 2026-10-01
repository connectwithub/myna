import { MynaError } from '@mynakit/cloud-api';
import { describe, expect, it } from 'vitest';
import { type DedupeStore, MemoryDedupeStore, WEBHOOK_DEFAULTS } from '../src/index.js';

/** A clock the test moves by hand, in milliseconds. */
function clock(start = 1_000_000) {
  let now = start;
  return {
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe('MemoryDedupeStore.claim', () => {
  it('is true the first time, false within the TTL and true again once it has passed', async () => {
    const time = clock();
    const store = new MemoryDedupeStore({ now: time.now });
    expect(await store.claim('message:wamid.1', 60)).toBe(true);
    time.advance(59_999);
    expect(await store.claim('message:wamid.1', 60)).toBe(false);
    time.advance(1);
    expect(await store.claim('message:wamid.1', 60)).toBe(true);
    expect(await store.claim('message:wamid.1', 60)).toBe(false);
  });

  it('keeps keys apart', async () => {
    const store = new MemoryDedupeStore();
    expect(await store.claim('status:wamid.1:delivered', 60)).toBe(true);
    expect(await store.claim('status:wamid.1:read', 60)).toBe(true);
    expect(await store.claim('status:wamid.1:delivered', 60)).toBe(false);
  });

  it('honours a different TTL per key', async () => {
    const time = clock();
    const store = new MemoryDedupeStore({ now: time.now });
    await store.claim('long', 100);
    await store.claim('short', 1);
    time.advance(1_000);
    expect(await store.claim('short', 1)).toBe(true);
    expect(await store.claim('long', 100)).toBe(false);
  });

  it('evicts the oldest key when one more than maxEntries is claimed', async () => {
    const store = new MemoryDedupeStore({ maxEntries: 3 });
    for (const key of ['a', 'b', 'c', 'd']) expect(await store.claim(key, 60)).toBe(true);
    expect(await store.claim('b', 60)).toBe(false);
    expect(await store.claim('c', 60)).toBe(false);
    expect(await store.claim('d', 60)).toBe(false);
    // `a` was evicted, so it is new again, and claiming it evicts `b`.
    expect(await store.claim('a', 60)).toBe(true);
    expect(await store.claim('b', 60)).toBe(true);
  });

  it('does not count a duplicate claim as a new entry', async () => {
    const store = new MemoryDedupeStore({ maxEntries: 2 });
    await store.claim('a', 60);
    await store.claim('b', 60);
    await store.claim('a', 60);
    await store.claim('a', 60);
    expect(await store.claim('b', 60)).toBe(false);
  });

  it('frees the room of expired keys before evicting live ones', async () => {
    const time = clock();
    const store = new MemoryDedupeStore({ maxEntries: 2, now: time.now });
    await store.claim('old', 1);
    await store.claim('live', 60);
    time.advance(2_000);
    expect(await store.claim('new', 60)).toBe(true);
    expect(await store.claim('live', 60)).toBe(false);
  });

  it('reads the clock from Date.now by default', async () => {
    const store = new MemoryDedupeStore();
    expect(await store.claim('k', 1)).toBe(true);
    expect(await store.claim('k', 1)).toBe(false);
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects a TTL of %s seconds',
    async (ttl) => {
      await expect(new MemoryDedupeStore().claim('k', ttl)).rejects.toBeInstanceOf(MynaError);
    },
  );
});

describe('MemoryDedupeStore.release', () => {
  it('makes a key claimable again', async () => {
    const store = new MemoryDedupeStore();
    await store.claim('message:wamid.1', 60);
    await store.release('message:wamid.1');
    expect(await store.claim('message:wamid.1', 60)).toBe(true);
  });

  it('resolves for a key that was never claimed', async () => {
    await expect(new MemoryDedupeStore().release('unknown')).resolves.toBeUndefined();
  });
});

describe('MemoryDedupeStore', () => {
  it('implements DedupeStore', () => {
    const store: DedupeStore = new MemoryDedupeStore();
    expect(typeof store.claim).toBe('function');
    expect(typeof store.release).toBe('function');
  });

  it('keeps WEBHOOK_DEFAULTS.memoryStoreMaxEntries keys by default', async () => {
    const store = new MemoryDedupeStore();
    const max = WEBHOOK_DEFAULTS.memoryStoreMaxEntries;
    for (let index = 0; index <= max; index += 1) await store.claim(`k${index}`, 60);
    // One more than the default evicted the first key only.
    expect(await store.claim(`k${max}`, 60)).toBe(false);
    expect(await store.claim('k1', 60)).toBe(false);
    expect(await store.claim('k0', 60)).toBe(true);
  });

  it.each([0, -1, 1.5, Number.NaN])('refuses maxEntries of %s', (maxEntries) => {
    expect(() => new MemoryDedupeStore({ maxEntries })).toThrow(MynaError);
  });
});
