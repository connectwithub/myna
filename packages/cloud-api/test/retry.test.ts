import { describe, expect, it } from 'vitest';
import { backoffDelay, DEFAULT_RETRY_POLICY, parseRetryAfter } from '../src/transport/retry.js';

describe('backoffDelay', () => {
  const policy = { maxAttempts: 5, baseDelayMs: 100, maxDelayMs: 1000 };

  it('doubles the window each attempt', () => {
    expect(backoffDelay(1, policy, () => 0.999)).toBe(99);
    expect(backoffDelay(2, policy, () => 0.999)).toBe(199);
    expect(backoffDelay(3, policy, () => 0.999)).toBe(399);
  });

  it('never exceeds maxDelayMs', () => {
    expect(backoffDelay(20, policy, () => 0.999)).toBeLessThan(1000);
  });

  it('can be zero (full jitter)', () => {
    expect(backoffDelay(3, policy, () => 0)).toBe(0);
  });

  it('has sane defaults', () => {
    expect(DEFAULT_RETRY_POLICY).toEqual({ maxAttempts: 3, baseDelayMs: 500, maxDelayMs: 30_000 });
  });
});

describe('parseRetryAfter', () => {
  it('reads seconds', () => {
    expect(parseRetryAfter('3')).toBe(3000);
  });

  it('reads an HTTP date relative to now', () => {
    const now = Date.parse('2026-10-01T10:00:00Z');
    expect(parseRetryAfter('Thu, 01 Oct 2026 10:00:05 GMT', now)).toBe(5000);
  });

  it('ignores missing or garbage values', () => {
    expect(parseRetryAfter(null)).toBeUndefined();
    expect(parseRetryAfter('')).toBeUndefined();
    expect(parseRetryAfter('soon')).toBeUndefined();
  });

  it('never returns a negative wait', () => {
    expect(parseRetryAfter('-5')).toBe(0);
  });
});
