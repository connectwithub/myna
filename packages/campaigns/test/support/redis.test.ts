import { describe, expect, it } from 'vitest';
import { redisKeys } from '../../src/ids.js';
import { ownKeyPatterns, redisTestsRun, testNames } from './redis.js';

describe('Redis test support', () => {
  it('runs Redis tests only when a URL is set', () => {
    expect(redisTestsRun(undefined)).toBe(false);
    expect(redisTestsRun('')).toBe(false);
    expect(redisTestsRun('redis://127.0.0.1:6379')).toBe(true);
  });

  it('gives each test its own prefix and queue name, valid for the key builder', () => {
    const names = Array.from({ length: 50 }, testNames);
    expect(new Set(names.map((n) => n.prefix)).size).toBe(50);
    expect(new Set(names.map((n) => n.queueName)).size).toBe(50);
    for (const { prefix } of names) expect(() => redisKeys(prefix)).not.toThrow();
  });

  it('owns only the keys under its prefix and queue name', () => {
    const names = { prefix: 'myna-test:abc', queueName: 'myna-test-abc' };
    expect(ownKeyPatterns(names)).toEqual(['myna-test:abc:*', 'bull:myna-test-abc:*']);
  });
});
