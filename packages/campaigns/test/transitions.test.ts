import { describe, expect, it } from 'vitest';
import { reduceStatus } from '../src/index.js';
import {
  addCounters,
  applyRunTransition,
  canUpdateRecipient,
  counterDeltas,
  countsOf,
  nextFailureStreak,
  pendingOf,
  RECIPIENT_STATES,
  ZERO_COUNTERS,
} from '../src/status.js';
import type { RecipientState, RunState } from '../src/types.js';

describe('reduceStatus', () => {
  const STATUSES = ['sent', 'delivered', 'read', 'failed', 'deleted'] as const;
  // Rows: current state; columns: sent, delivered, read, failed, deleted. '-' is unchanged.
  const TABLE: Record<RecipientState, ReadonlyArray<string>> = {
    sending: ['sent', 'delivered', 'read', 'failed', 'deleted'],
    unknown: ['sent', 'delivered', 'read', 'failed', 'deleted'],
    sent: ['-', 'delivered', 'read', 'failed', 'deleted'],
    delivered: ['-', '-', 'read', '-', 'deleted'],
    read: ['-', '-', '-', '-', 'deleted'],
    queued: ['-', '-', '-', '-', '-'],
    retrying: ['-', '-', '-', '-', '-'],
    failed: ['-', '-', '-', '-', '-'],
    deleted: ['-', '-', '-', '-', '-'],
    skipped: ['-', '-', '-', '-', '-'],
  };

  it('moves a recipient forward only, as the table says', () => {
    for (const current of RECIPIENT_STATES) {
      for (const [i, incoming] of STATUSES.entries()) {
        const expected = TABLE[current][i] === '-' ? current : TABLE[current][i];
        expect(reduceStatus(current, incoming), `${current} + ${incoming}`).toBe(expected);
      }
    }
  });

  it('ignores statuses it does not know, played included', () => {
    for (const current of RECIPIENT_STATES) {
      expect(reduceStatus(current, 'played')).toBe(current);
      expect(reduceStatus(current, 'warning')).toBe(current);
      expect(reduceStatus(current, '')).toBe(current);
    }
  });
});

describe('canUpdateRecipient', () => {
  it('allows the send-side changes of the table only', () => {
    const allowed = (to: Parameters<typeof canUpdateRecipient>[1]) =>
      [null, ...RECIPIENT_STATES].filter((from) => canUpdateRecipient(from, to));
    expect(allowed('retrying')).toEqual(['sending']);
    expect(allowed('failed')).toEqual(['sending']);
    expect(allowed('unknown')).toEqual(['sending']);
    expect(allowed('skipped')).toEqual([null, 'queued', 'retrying']);
    expect(allowed('sent')).toEqual(RECIPIENT_STATES);
  });
});

describe('nextFailureStreak', () => {
  it('adds one for a failure that counts toward the breaker, resets on sent, and keeps it otherwise', () => {
    expect(nextFailureStreak(2, { state: 'failed', countsTowardBreaker: true })).toBe(3);
    expect(nextFailureStreak(2, { state: 'failed', countsTowardBreaker: false })).toBe(2);
    expect(nextFailureStreak(2, { state: 'failed' })).toBe(2);
    expect(nextFailureStreak(2, { state: 'sent' })).toBe(0);
    for (const state of ['retrying', 'unknown', 'skipped'] as const) {
      expect(nextFailureStreak(2, { state, countsTowardBreaker: true })).toBe(2);
    }
  });
});

describe('counters', () => {
  it('counts each state where the table says', () => {
    expect(countsOf(null)).toEqual(ZERO_COUNTERS);
    expect(countsOf({ state: 'queued' })).toEqual({ ...ZERO_COUNTERS, queued: 1 });
    expect(countsOf({ state: 'read' })).toEqual({
      ...ZERO_COUNTERS,
      queued: 1,
      sent: 1,
      delivered: 1,
      read: 1,
    });
    expect(countsOf({ state: 'deleted' })).toEqual({
      ...ZERO_COUNTERS,
      queued: 1,
      sent: 1,
      delivered: 1,
    });
    expect(countsOf({ state: 'deleted', readAt: 1 })).toMatchObject({ read: 1 });
    expect(countsOf({ state: 'unknown' })).toEqual({ ...ZERO_COUNTERS, queued: 1, unknown: 1 });
  });

  it('turns a change into deltas, and deltas back into counters', () => {
    const deltas = counterDeltas({ state: 'sent' }, { state: 'failed' });
    expect(deltas).toEqual({ ...ZERO_COUNTERS, sent: -1, failed: 1 });
    expect(counterDeltas(null, { state: 'skipped' })).toEqual({
      ...ZERO_COUNTERS,
      queued: 1,
      skipped: 1,
    });
    const counters = addCounters({ ...ZERO_COUNTERS, queued: 2, sent: 2 }, deltas);
    expect(counters).toEqual({ ...ZERO_COUNTERS, queued: 2, sent: 1, failed: 1 });
    expect(pendingOf({ ...ZERO_COUNTERS, queued: 5, sent: 1, failed: 1, unknown: 1 })).toBe(2);
  });
});

describe('applyRunTransition', () => {
  const now = 5000;
  const base: RunState = {
    status: 'scheduled',
    runAttempt: 0,
    pass: 0,
    limitPauses: 0,
    failureStreak: 0,
    createdAt: 1,
    updatedAt: 1,
  };
  const idle = { passFinished: false, counters: ZERO_COUNTERS };

  it('starts a scheduled run with the next attempt and pass 1', () => {
    expect(applyRunTransition(base, { kind: 'start' }, now, idle)).toEqual({
      ...base,
      status: 'running',
      runAttempt: 1,
      pass: 1,
      startedAt: now,
      updatedAt: now,
    });
  });

  it('starts with both run counters at 0, whatever they were', () => {
    const stale: RunState = { ...base, limitPauses: 3, failureStreak: 4 };
    expect(applyRunTransition(stale, { kind: 'start' }, now, idle)).toMatchObject({
      limitPauses: 0,
      failureStreak: 0,
    });
  });

  it('counts rate-limit pauses in a row: a pause adds one, its own end keeps it, resume clears it', () => {
    let run: RunState = { ...base, status: 'running', runAttempt: 1, pass: 1, failureStreak: 2 };
    const step = (transition: Parameters<typeof applyRunTransition>[1]) => {
      const next = applyRunTransition(run, transition, now, idle);
      if (!next) throw new Error(`${transition.kind} refused`);
      run = next;
      return run;
    };
    expect(step({ kind: 'pause-for-limit', resumeAt: 10 }).limitPauses).toBe(1);
    expect(step({ kind: 'end-limit-pause', resumeAt: 10 }).limitPauses).toBe(1);
    expect(step({ kind: 'pause-for-limit', resumeAt: 20 }).limitPauses).toBe(2);
    expect(step({ kind: 'halt', reason: { kind: 'rate_limited' } }).limitPauses).toBe(2);
    expect(step({ kind: 'resume' })).toMatchObject({ limitPauses: 0, failureStreak: 2 });
  });

  it('turns a rate-limit pause into a manual one that no longer ends by itself', () => {
    const limited: RunState = {
      ...base,
      status: 'paused',
      runAttempt: 1,
      pass: 1,
      pauseReason: 'rate_limit',
      resumeAt: 10,
      limitPauses: 1,
    };
    const manual = applyRunTransition(limited, { kind: 'pause' }, now, idle);
    expect(manual).toMatchObject({
      status: 'paused',
      pauseReason: 'manual',
      pausedAt: now,
      limitPauses: 1,
    });
    expect(manual?.resumeAt).toBeUndefined();
    expect(
      applyRunTransition(manual as RunState, { kind: 'end-limit-pause', resumeAt: 10 }, now, idle),
    ).toBeNull();
    expect(applyRunTransition(manual as RunState, { kind: 'pause' }, now, idle)).toBeNull();
  });

  it('completes only a running run whose pass is finished with nothing pending', () => {
    const running: RunState = { ...base, status: 'running', runAttempt: 1, pass: 1 };
    const settled = { ...ZERO_COUNTERS, queued: 2, sent: 1, skipped: 1 };
    const pending = { ...ZERO_COUNTERS, queued: 2, sent: 1 };
    const complete = { kind: 'complete' } as const;
    expect(
      applyRunTransition(running, complete, now, { passFinished: false, counters: settled }),
    ).toBeNull();
    expect(
      applyRunTransition(running, complete, now, { passFinished: true, counters: pending }),
    ).toBeNull();
    expect(
      applyRunTransition(running, complete, now, { passFinished: true, counters: settled }),
    ).toMatchObject({
      status: 'completed',
      completedAt: now,
    });
    const paused: RunState = { ...running, status: 'paused', pauseReason: 'manual' };
    expect(
      applyRunTransition(paused, complete, now, { passFinished: true, counters: settled }),
    ).toBeNull();
  });

  it('clears the total on a new pass and records it for the current one', () => {
    const running: RunState = { ...base, status: 'running', runAttempt: 1, pass: 1, total: 10 };
    const paused = applyRunTransition(running, { kind: 'pause' }, now, idle);
    expect(paused?.total).toBe(10);
    const resumed = applyRunTransition(paused as RunState, { kind: 'resume' }, now, idle);
    expect(resumed?.total).toBeUndefined();
    expect(
      applyRunTransition(
        resumed as RunState,
        { kind: 'set-total', runAttempt: 1, pass: 2, total: 12 },
        now,
        idle,
      ),
    ).toMatchObject({ status: 'running', total: 12 });
  });

  it('refuses a fenced transition for another attempt', () => {
    const running: RunState = { ...base, status: 'running', runAttempt: 2, pass: 1 };
    expect(
      applyRunTransition(
        running,
        { kind: 'pause-for-limit', resumeAt: 9, runAttempt: 1 },
        now,
        idle,
      ),
    ).toBeNull();
    expect(
      applyRunTransition(
        running,
        { kind: 'pause-for-limit', resumeAt: 9, runAttempt: 2 },
        now,
        idle,
      ),
    ).toMatchObject({ status: 'paused', pauseReason: 'rate_limit', resumeAt: 9 });
  });
});
