import { describe, expect, it } from 'vitest';
import { CATEGORY_ACTIONS } from '../src/defaults.js';
import { DEFAULT_CODE_ACTIONS, DEFAULT_RUNNER_OPTIONS } from '../src/index.js';

describe('DEFAULT_RUNNER_OPTIONS', () => {
  it('holds the documented defaults', () => {
    expect(DEFAULT_RUNNER_OPTIONS).toEqual({
      concurrency: 25,
      batchSize: 500,
      maxOutstanding: 2000,
      maxAttempts: 5,
      tickMs: 5000,
      staleClaimMs: 600_000,
      maxLimitPauses: 8,
      haltAfterFailures: 50,
      hookTimeoutMs: 5000,
      progressIntervalMs: 1000,
      throughput: 80,
    });
  });
});

describe('DEFAULT_CODE_ACTIONS', () => {
  const byAction = (action: string) =>
    Object.entries(DEFAULT_CODE_ACTIONS)
      .filter(([, a]) => a === action)
      .map(([code]) => code)
      .sort();

  it('maps each listed code to its action', () => {
    expect(byAction('pause-for-limit')).toEqual(['130429']);
    expect(byAction('retry')).toEqual(['131056', '4', '80007']);
    expect(byAction('fail-recipient')).toEqual(['132005', '132007', '132012']);
    expect(byAction('halt-run')).toEqual(
      [
        '0',
        '3',
        '10',
        '190',
        '131005',
        '131048',
        '133016',
        '132000',
        '132001',
        '132015',
        '132016',
        '132068',
        '132069',
        '131031',
        '131037',
        '131042',
        '131045',
        '133010',
        '368',
        '100/33',
        '131053',
      ].sort(),
    );
    expect(byAction('delivery-unknown')).toEqual([]);
  });

  it('is frozen', () => {
    expect(Object.isFrozen(DEFAULT_CODE_ACTIONS)).toBe(true);
    expect(Object.isFrozen(CATEGORY_ACTIONS)).toBe(true);
  });

  it('falls back by category: recipient and permanent fail the recipient, transient retries', () => {
    expect(CATEGORY_ACTIONS).toMatchObject({
      recipient: 'fail-recipient',
      permanent: 'fail-recipient',
      transient: 'retry',
    });
  });
});
