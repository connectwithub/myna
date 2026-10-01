import { describe, expect, it } from 'vitest';
import { manualClock, sleep, waitFor } from './time.js';

describe('manualClock', () => {
  it('moves only when told, and only forward when advanced', () => {
    const clock = manualClock(100);
    expect(clock.now()).toBe(100);
    expect(clock.advance(50)).toBe(150);
    expect(clock.now()).toBe(150);
    clock.set(10);
    expect(clock.now()).toBe(10);
    expect(() => clock.advance(-1)).toThrow(RangeError);
    expect(manualClock().now()).toBe(Date.UTC(2026, 9, 1));
  });

  it('can be passed around as a plain function', () => {
    const { now, advance } = manualClock(0);
    advance(5);
    expect(now()).toBe(5);
  });
});

describe('sleep and waitFor', () => {
  it('sleeps at least the time asked', async () => {
    const started = Date.now();
    await sleep(30);
    expect(Date.now() - started).toBeGreaterThanOrEqual(25);
  });

  it('returns the first truthy value of the probe', async () => {
    let n = 0;
    expect(await waitFor(() => (++n >= 3 ? `after ${n}` : undefined), { intervalMs: 1 })).toBe(
      'after 3',
    );
  });

  it('fails with the condition named once the time is up', async () => {
    await expect(waitFor(() => false, { timeoutMs: 30, message: 'the end' })).rejects.toThrow(
      /Timed out after 30 ms waiting for the end/,
    );
  });
});
