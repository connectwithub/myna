import { describe, expect, it } from 'vitest';
import {
  APP_SECRET_CANARY,
  CANARIES,
  expectNoSecrets,
  findSecrets,
  HTTP_TOKEN_CANARY,
  serialise,
  TOKEN_CANARY,
} from './secrets.js';

describe('the secret canaries', () => {
  it('are shaped like the secrets they stand for', () => {
    expect(TOKEN_CANARY).toMatch(/^EAA[A-Za-z0-9]{20,}$/);
    expect(APP_SECRET_CANARY.length).toBeGreaterThanOrEqual(32);
    expect(HTTP_TOKEN_CANARY.length).toBeGreaterThanOrEqual(32);
  });

  it('each have a fragment of their own', () => {
    const canaries = [TOKEN_CANARY, APP_SECRET_CANARY, HTTP_TOKEN_CANARY];
    CANARIES.forEach((canary, index) => {
      expect(canaries[index]).toContain(canary.fragment);
    });
  });
});

describe('finding secrets', () => {
  it('finds a canary anywhere in a value, or a fragment of one', () => {
    expect(findSecrets({ a: [{ b: `x${TOKEN_CANARY}y` }] })).toEqual(['access token']);
    expect(findSecrets(new Error(`failed: ${APP_SECRET_CANARY.slice(3, 25)}`))).toEqual([
      'app secret',
    ]);
    expect(findSecrets(new Map([['k', HTTP_TOKEN_CANARY]]))).toEqual(['HTTP token']);
    expect(findSecrets(new Set([TOKEN_CANARY]))).toEqual(['access token']);
    expect(findSecrets(new TextEncoder().encode(TOKEN_CANARY))).toEqual(['access token']);
    expect(findSecrets('[redacted]')).toEqual([]);
  });

  it('serialises errors with their cause, and survives cycles', () => {
    const error = new Error('outer', { cause: new Error(`inner ${TOKEN_CANARY}`) });
    expect(serialise(error)).toContain('inner');
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(serialise(cyclic)).toContain('[circular]');
    expect(serialise(undefined)).toBe('undefined');
    expect(serialise(10n)).toBe('"10"');
  });

  it('fails a test on a leak, and passes a clean value', () => {
    expect(() => expectNoSecrets({ token: TOKEN_CANARY })).toThrow('a secret leaked');
    expect(() => expectNoSecrets({ token: '[redacted]' })).not.toThrow();
  });
});
