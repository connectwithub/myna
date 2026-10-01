import { describe, expect, it } from 'vitest';
import {
  isFinalAttempt,
  normaliseAttempts,
  THROWN_RETRY_MAX_MS,
  thrownRetryDelayMs,
} from '../src/queue/attempts.js';

describe('isFinalAttempt', () => {
  it.each([
    [0, 1, true],
    [0, 3, false],
    [1, 3, false],
    [2, 3, true],
    [3, 3, true],
    [0, 5, false],
    [4, 5, true],
  ])('with %i attempts made of %i is %s', (attemptsMade, attempts, final) => {
    expect(isFinalAttempt({ attemptsMade, attempts })).toBe(final);
  });
});

describe('normaliseAttempts', () => {
  it('reads missing, negative or odd counts as safe values', () => {
    expect(normaliseAttempts({})).toEqual({ attemptsMade: 0, attempts: 1 });
    expect(normaliseAttempts({ attemptsMade: -2, attempts: 0 })).toEqual({
      attemptsMade: 0,
      attempts: 1,
    });
    expect(normaliseAttempts({ attemptsMade: 2.7, attempts: 3.2 })).toEqual({
      attemptsMade: 2,
      attempts: 3,
    });
    expect(
      normaliseAttempts({ attemptsMade: Number.NaN, attempts: Number.POSITIVE_INFINITY }),
    ).toEqual({
      attemptsMade: 0,
      attempts: 1,
    });
    expect(normaliseAttempts({ attemptsMade: 4, attempts: 5 })).toEqual({
      attemptsMade: 4,
      attempts: 5,
    });
  });
});

describe('thrownRetryDelayMs', () => {
  it('waits 1 s after the first failed attempt, doubling up to 60 s', () => {
    expect([1, 2, 3, 4, 5, 6, 7, 8].map(thrownRetryDelayMs)).toEqual([
      1000, 2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000,
    ]);
    expect(thrownRetryDelayMs(0)).toBe(1000);
    expect(thrownRetryDelayMs(10_000)).toBe(THROWN_RETRY_MAX_MS);
  });
});
